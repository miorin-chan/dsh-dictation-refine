import type { Context } from '@deepseek-ai/cordis'
import {
  createModelCache,
  createPythonRuntime,
  createWorkerCoordinator,
  huggingFace,
  normalizeCacheRoot,
  parseIdleTimeoutMs,
  resolveUvTarget,
  type CoordinatedWorker,
  type ManagedPythonRuntime,
  type ModelCache,
} from '@miorin/local-model-cache'
import { isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  allLocalModels,
  type LocalCatalogSnapshot,
  type LocalEngineId,
  type LocalEntry,
  type LocalEntryPhase,
  type LocalInstructModel,
  type LocalRuntimeState,
} from './local-catalog.js'
import { validEnvelope, validInput, type Answer, type EditEnvelope, type EditRequest } from './local-edit.js'
import { Inference, resolveLlamaTarget, type InferenceTarget, type LlamaTarget } from './local-inference.js'

export const DEFAULT_LOCAL_IDLE_MS = 180_000
const MLX_PROBE = 'import mlx.core as mx, mlx_lm; assert mx.metal.is_available()'

export interface LocalConfig {
  dataRoot?: string
  mlxRuntimeDirectory?: string
  pythonPath?: string
}

export interface LocalRuntimePreferences {
  readonly engine: LocalEngineId
  readonly idleTimeoutMs: number
}

export interface LocalModelsOptions {
  readonly engines?: readonly LocalEngineId[]
  readonly llamaTarget?: LlamaTarget
  readonly mlxRuntime?: ManagedPythonRuntime
  readonly initialEngine?: LocalEngineId
  readonly initialIdleTimeoutMs?: number
  readonly onPersist?: (state: LocalRuntimePreferences) => Promise<void> | void
}

function isEngineId(value: unknown): value is LocalEngineId {
  return value === 'gguf' || value === 'mlx'
}

export class LocalInstructModels {
  readonly entries: LocalEntry[]
  private readonly specs: readonly LocalInstructModel[]
  private readonly engines: readonly LocalEngineId[]
  private readonly llamaTarget?: LlamaTarget
  private readonly mlxRuntime?: ManagedPythonRuntime
  private readonly onPersist?: (state: LocalRuntimePreferences) => Promise<void> | void
  private readonly coordinator
  private readonly adapters = new Map<string, CoordinatedWorker>()
  private readonly engine = new Inference()
  private readonly active = new Map<string, number>()
  private readonly lifetime = new AbortController()
  private currentEngine: LocalEngineId
  private closed = false
  private waking = false
  private warmId?: string
  private transfer?: { id: string; cancel: AbortController; done: Promise<void> }

  constructor(
    private cache: ModelCache | undefined,
    catalog: readonly LocalInstructModel[] = allLocalModels,
    options: LocalModelsOptions = {},
  ) {
    this.specs = catalog
    this.llamaTarget = options.llamaTarget
    this.mlxRuntime = options.mlxRuntime
    this.onPersist = options.onPersist
    const detectedEngines = options.engines ?? this.inferEngines(catalog)
    this.engines = cache ? detectedEngines : []
    this.currentEngine = options.initialEngine && this.engines.includes(options.initialEngine)
      ? options.initialEngine
      : (this.engines[0] ?? 'gguf')
    const initialIdle = options.initialIdleTimeoutMs !== undefined
      ? parseIdleTimeoutMs(options.initialIdleTimeoutMs, 'Local idleTimeoutMs')
      : DEFAULT_LOCAL_IDLE_MS
    this.coordinator = createWorkerCoordinator({ idleTimeoutMs: initialIdle })
    this.engine.setOnExit(() => {
      const exitedId = this.warmId
      this.warmId = undefined
      if (exitedId) {
        const adapter = this.adapters.get(exitedId)
        if (adapter) this.coordinator.notifyExit(adapter)
      }
    })
    this.entries = catalog.map(({ id, name, engine, profile, bytes }) => ({
      id, name, engine, profile, bytes, phase: 'checking', received: 0, removable: false, warm: false,
    }))
  }

  private inferEngines(catalog: readonly LocalInstructModel[]): readonly LocalEngineId[] {
    const found: LocalEngineId[] = []
    if (catalog.some(item => item.engine === 'gguf')) found.push('gguf')
    if (this.mlxRuntime && catalog.some(item => item.engine === 'mlx')) found.push('mlx')
    return found
  }

  private adapterFor(id: string): CoordinatedWorker {
    let adapter = this.adapters.get(id)
    if (!adapter) {
      const self = this
      adapter = {
        get loaded() { return self.warmId === id && self.engine.loaded },
        // Operations invoke Inference.run directly so cold starts avoid an extra warmup round trip.
        ensureStarted: async () => {},
        stop: async () => {
          if (self.warmId === id) self.warmId = undefined
          await self.engine.stop()
        },
      }
      this.adapters.set(id, adapter)
    }
    return adapter
  }

  private inUse(id: string): boolean {
    return (this.active.get(id) ?? 0) > 0
  }

  private runtimeStateFor(engine: LocalEngineId): LocalRuntimeState {
    if (engine === 'gguf') {
      return this.engines.includes('gguf') ? 'ready' : 'missingNative'
    }
    return this.mlxRuntime?.status ?? 'invalidPython'
  }

  private acceleratorFor(engine: LocalEngineId) {
    if (engine === 'gguf') return this.llamaTarget?.accelerator
    return 'metal' as const
  }

  private targetFor(spec: LocalInstructModel, directory: string): InferenceTarget {
    if (spec.engine === 'gguf') return { engine: 'gguf', path: join(directory, spec.file) }
    const pythonPath = this.mlxRuntime?.pythonPath
    if (!pythonPath) throw new Error('MLX runtime unavailable')
    return { engine: 'mlx', directory, pythonPath }
  }

  private async inspectPhase(spec: LocalInstructModel, probeRuntime = true): Promise<{ phase: LocalEntryPhase; received: number }> {
    try {
      const { state, storedBytes } = await this.cache!.inspect(spec.model)
      if (state === 'invalid') return { phase: 'invalid', received: 0 }
      if (state === 'ready') {
        if (spec.engine === 'mlx') {
          if (!this.mlxRuntime) return { phase: 'unprepared', received: storedBytes }
          if (this.mlxRuntime.status === 'installing') return { phase: 'preparing', received: storedBytes }
          if (this.mlxRuntime.status === 'unchecked' && probeRuntime) {
            await this.mlxRuntime.check()
          }
          return {
            phase: this.mlxRuntime.status === 'ready' ? 'ready' : 'unprepared',
            received: storedBytes,
          }
        }
        return { phase: 'ready', received: storedBytes }
      }
      return { phase: 'missing', received: state === 'partial' ? storedBytes : 0 }
    } catch {
      return { phase: 'invalid', received: 0 }
    }
  }

  async readyModels(): Promise<{ id: string; name: string }[]> {
    if (!this.cache || !this.engines.length) return []
    const ready: { id: string; name: string }[] = []
    for (let i = 0; i < this.specs.length; i++) {
      const spec = this.specs[i]
      if (!this.engines.includes(spec.engine)) continue
      const entry = this.entries[i]
      if (entry.phase === 'downloading' || entry.phase === 'preparing' || entry.phase === 'removing') continue
      const { phase } = await this.inspectPhase(spec)
      if (phase === 'ready') ready.push({ id: spec.id, name: spec.name })
    }
    return ready
  }

  async list(): Promise<LocalCatalogSnapshot> {
    if (!this.cache || !this.engines.length) {
      return {
        supported: false,
        engine: 'gguf',
        engines: [],
        runtime: 'missingNative',
        idleTimeoutMs: this.coordinator.idleTimeoutMs,
        storedBytes: 0,
        models: [],
      }
    }
    const inspected = await Promise.all(this.entries.map(async (item, index) => {
      const spec = this.specs[index]
      if (!this.engines.includes(spec.engine)) {
        return { entry: item, received: 0 }
      }
      if (item.phase !== 'downloading' && item.phase !== 'preparing' && item.phase !== 'removing') {
        const previous = item.phase
        const { phase, received } = await this.inspectPhase(spec)
        if (item.phase === previous) {
          if (!(phase === 'missing' && previous === 'failed')) item.phase = phase
          item.received = received
        }
      }
      return { entry: item, received: item.received }
    }))

    const storedBytes = inspected.reduce((sum, { received }) => sum + received, 0)
    const activeIndex = this.warmId ? this.entries.findIndex(item => item.id === this.warmId) : -1
    const activeEntry = activeIndex >= 0 ? this.entries[activeIndex] : undefined
    const activeModel = activeEntry && activeEntry.engine !== this.currentEngine && this.engine.loaded
      ? { id: activeEntry.id, name: activeEntry.name, engine: activeEntry.engine }
      : undefined

    const models = this.entries
      .filter(item => item.engine === this.currentEngine)
      .map(item => ({
        ...item,
        removable: (item.phase === 'ready' || item.phase === 'unprepared') && !this.inUse(item.id),
        warm: item.phase === 'ready' && this.warmId === item.id && this.engine.loaded,
      }))

    return {
      supported: true,
      engine: this.currentEngine,
      engines: [...this.engines],
      accelerator: this.acceleratorFor(this.currentEngine),
      runtime: this.runtimeStateFor(this.currentEngine),
      idleTimeoutMs: this.coordinator.idleTimeoutMs,
      storedBytes,
      ...(activeModel ? { activeModel } : {}),
      models,
    }
  }

  private async persist() {
    await this.onPersist?.({
      engine: this.currentEngine,
      idleTimeoutMs: this.coordinator.idleTimeoutMs,
    })
  }

  async manage(
    input: { action?: unknown; id?: unknown; engine?: unknown; idleTimeoutMs?: unknown; confirmBytes?: unknown },
    signal: AbortSignal,
  ): Promise<LocalCatalogSnapshot> {
    if (this.closed) throw new Error('Local models disabled')
    const action = input?.action
    if (action === 'engine') {
      if (!isEngineId(input.engine) || !this.engines.includes(input.engine)) {
        throw new Error('Unknown local engine')
      }
      this.currentEngine = input.engine
      await this.persist()
      return this.list()
    }
    if (action === 'idle') {
      const next = parseIdleTimeoutMs(input.idleTimeoutMs, 'Local idleTimeoutMs')
      this.coordinator.setIdleTimeoutMs(next)
      await this.persist()
      return this.list()
    }

    const index = this.entries.findIndex(entry => entry.id === input?.id)
    const cache = this.cache
    if (index === -1 || !cache) throw new Error('Unknown local model')
    const item = this.entries[index]
    const spec = this.specs[index]
    if (!this.engines.includes(spec.engine)) throw new Error('Unknown local model')
    const { id, bytes } = item

    if (action === 'warm') {
      const timeoutMs = spec.engine === 'mlx' ? 120_000 : 28_000
      await this.run(id, null, AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]))
    } else if (action === 'cancel' && this.transfer?.id === id) {
      this.transfer.cancel.abort()
      await this.transfer.done
    } else if (
      (action === 'download' || action === 'prepare')
      && !this.transfer
      && (item.phase === 'missing' || item.phase === 'failed' || item.phase === 'unprepared')
    ) {
      const cancel = new AbortController()
      const startPhase = item.phase
      item.phase = spec.engine === 'mlx' && this.mlxRuntime?.status !== 'ready' ? 'preparing' : 'downloading'
      const done = (async () => {
        if (spec.engine === 'mlx') {
          if (!this.mlxRuntime) throw new Error('MLX runtime unavailable')
          if (!await this.mlxRuntime.check(cancel.signal)) {
            item.phase = 'preparing'
            await this.mlxRuntime.install(cancel.signal)
          }
        }
        const inspected = await cache.inspect(spec.model, { signal: cancel.signal })
        if (inspected.state !== 'ready') {
          item.phase = 'downloading'
          await cache.download(spec.model, {
            signal: cancel.signal,
            onProgress: ({ completedBytes }) => { item.received = completedBytes },
          })
        }
        item.phase = 'ready'
        item.received = bytes
      })().catch(async () => {
        if (cancel.signal.aborted) {
          const next = await this.inspectPhase(spec, false)
          item.phase = next.phase === 'missing' ? 'missing' : startPhase === 'unprepared' ? 'unprepared' : next.phase
          item.received = next.received
        } else {
          item.phase = 'failed'
        }
      }).finally(() => {
        this.transfer = undefined
      })
      this.transfer = { id, cancel, done }
    } else if (
      action === 'remove'
      && input.confirmBytes === bytes
      && (item.phase === 'ready' || item.phase === 'unprepared')
      && !this.inUse(id)
    ) {
      item.phase = 'removing'
      try {
        if (this.warmId === id) {
          await this.coordinator.stopIfCurrent(this.adapterFor(id))
        }
        await cache.remove(spec.model, { expectedBytes: bytes, canRemove: () => !this.closed && !this.inUse(id) })
      } finally {
        const next = await this.inspectPhase(spec, false)
        item.phase = next.phase
        item.received = next.received
      }
    } else {
      throw new Error('Local model operation unavailable')
    }
    return this.list()
  }

  async wake(id: string): Promise<boolean> {
    if (this.closed || !this.cache || this.waking || this.coordinator.busy || this.inUse(id)) return false
    if (this.warmId === id && this.engine.loaded) return false
    const index = this.entries.findIndex(item => item.id === id)
    if (index === -1) return false
    const entry = this.entries[index]
    const spec = this.specs[index]
    if (!this.engines.includes(spec.engine) || entry.phase === 'downloading' || entry.phase === 'preparing' || entry.phase === 'removing') {
      return false
    }
    this.waking = true
    try {
      const { phase } = await this.inspectPhase(spec)
      if (phase !== 'ready' || this.closed || this.coordinator.busy) return false
      const timeoutMs = spec.engine === 'mlx' ? 120_000 : 28_000
      await this.run(id, null, AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(timeoutMs)]))
      return true
    } catch {
      return false
    } finally {
      this.waking = false
    }
  }

  async edit(
    id: string, text: string, instructions: string,
    prefixes: readonly string[], signal: AbortSignal, envelope?: EditEnvelope,
  ): Promise<Answer> {
    signal.throwIfAborted()
    if (typeof text !== 'string' || typeof instructions !== 'string' || !text.trim() || !instructions.trim()
      || !validInput(text, instructions) || !Array.isArray(prefixes) || prefixes.length > 64) {
      throw new Error('Invalid input')
    }
    if (envelope !== undefined && !validEnvelope(envelope, instructions)) throw new Error('Invalid input')
    const candidates = [...prefixes]
    if (candidates.some(p => typeof p !== 'string' || !p || Buffer.byteLength(p) > 512)) {
      throw new Error('Invalid prefix')
    }
    const cleanEnvelope: EditEnvelope | undefined = envelope
      ? {
          framedText: envelope.framedText,
          ...(envelope.example ? { example: { prompt: envelope.example.prompt, response: envelope.example.response } } : {}),
        }
      : undefined
    return this.run(id, { text, instructions, prefixes: candidates, ...(cleanEnvelope && { envelope: cleanEnvelope }) }, signal)
  }

  async run(id: string, options: EditRequest | null, signal: AbortSignal): Promise<Answer> {
    signal.throwIfAborted()
    const index = this.entries.findIndex(item => item.id === id)
    const entry = this.entries[index]
    const spec = this.specs[index]
    if (
      this.closed || !this.cache || !entry || !spec || !this.engines.includes(spec.engine)
      || entry.phase === 'removing' || entry.phase === 'downloading' || entry.phase === 'preparing'
    ) {
      throw new Error('Local model unavailable')
    }
    this.active.set(id, (this.active.get(id) ?? 0) + 1)
    const stop = AbortSignal.any([signal, this.lifetime.signal])
    const adapter = this.adapterFor(id)
    try {
      const answer = await this.coordinator.run(id, adapter, stop, async () => {
        stop.throwIfAborted()
        if (this.closed || entry.phase === 'removing' || entry.phase === 'downloading' || entry.phase === 'preparing') {
          throw new Error('Local model unavailable')
        }
        if (spec.engine === 'mlx' && this.mlxRuntime && !await this.mlxRuntime.check(stop)) {
          throw new Error('MLX runtime unavailable')
        }
        const directory = await this.cache!.resolve(spec.model, { signal: stop })
        if (this.closed) throw new Error('Plugin disabled')
        const target = this.targetFor(spec, directory)
        const request = options && { ...options, profile: spec.profile }
        const result = await this.engine.run(target, request, stop)
        this.warmId = id
        return result
      })
      if (!answer) throw new Error('Local model unavailable')
      return answer
    } finally {
      const left = (this.active.get(id) ?? 1) - 1
      if (left > 0) this.active.set(id, left)
      else this.active.delete(id)
    }
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    this.lifetime.abort()
    this.transfer?.cancel.abort()
    await this.transfer?.done
    await this.coordinator.close()
    await this.engine.stop()
  }
}

export function openLocal(
  ctx: Context,
  config: LocalConfig = {},
  options: Pick<LocalModelsOptions, 'initialEngine' | 'initialIdleTimeoutMs' | 'onPersist'> = {},
): LocalInstructModels {
  const configured = config.dataRoot !== undefined
    ? (typeof config.dataRoot === 'string' && isAbsolute(config.dataRoot) ? config.dataRoot : undefined)
    : (process.env.DSH_HOME && isAbsolute(process.env.DSH_HOME)
      ? join(process.env.DSH_HOME, 'dictation-refine') : undefined)
  const llamaTarget = resolveLlamaTarget()
  const mlxHost = process.platform === 'darwin' && process.arch === 'arm64' ? resolveUvTarget() : undefined
  const engines: LocalEngineId[] = [
    ...(llamaTarget ? ['gguf' as const] : []),
    ...(mlxHost ? ['mlx' as const] : []),
  ]
  const root = configured && engines.length > 0 ? normalizeCacheRoot(configured) : undefined
  const cache = root ? createModelCache({
    root,
    namespace: 'models',
    sources: { huggingface: huggingFace('https://huggingface.co') },
  }) : undefined
  const mlxRuntimeDirectory = config.mlxRuntimeDirectory !== undefined
    ? (typeof config.mlxRuntimeDirectory === 'string' && isAbsolute(config.mlxRuntimeDirectory)
      ? normalizeCacheRoot(config.mlxRuntimeDirectory) : undefined)
    : (root ? join(root, 'mlx-runtime') : undefined)
  const mlxRuntime = root && mlxHost && mlxRuntimeDirectory ? createPythonRuntime({
    target: mlxHost,
    runtimeDirectory: mlxRuntimeDirectory,
    venvName: 'venv',
    pythonPath: config.pythonPath,
    requirementsPath: fileURLToPath(new URL('../requirements-mlx.txt', import.meta.url)),
    probeCode: MLX_PROBE,
    label: 'MLX',
  }) : undefined
  const local = new LocalInstructModels(cache, allLocalModels, {
    engines,
    llamaTarget,
    mlxRuntime,
    ...options,
  })
  ctx.effect(() => () => local.close())
  return local
}

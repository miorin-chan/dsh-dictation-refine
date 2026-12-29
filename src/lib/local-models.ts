import type { Context } from '@deepseek-ai/cordis'
import { createModelCache, huggingFace, type ModelCache } from '@miorin/local-model-cache'
import { realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join, resolve, sep } from 'node:path'
import { models, type LocalEntry, type LocalInstructModel } from './local-catalog.js'
import { validEnvelope, validInput, type Answer, type EditEnvelope, type EditRequest } from './local-edit.js'
import { Inference, nativeBinding } from './local-inference.js'

export interface LocalConfig {
  dataRoot?: string
}

const TMP = resolve(tmpdir())
const REAL_TMP = realpathSync(TMP)

// Canonicalize only the OS temp-dir alias (e.g. macOS /var -> /private/var) so
// local-model-cache keeps rejecting any symlink inside user or test roots.
function normalizePrefix(path: string) {
  const resolved = resolve(path)
  return REAL_TMP !== TMP && (resolved === TMP || resolved.startsWith(TMP + sep))
    ? REAL_TMP + resolved.slice(TMP.length) : resolved
}

function waitTurn(previous: Promise<void>, signal: AbortSignal) {
  if (signal.aborted) return Promise.reject(signal.reason)
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => reject(signal.reason)
    signal.addEventListener('abort', onAbort, { once: true })
    previous.then(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    })
  })
}

export class LocalInstructModels {
  readonly entries: LocalEntry[]
  private readonly specs: readonly LocalInstructModel[]
  private closed = false
  private readonly lifetime = new AbortController()
  private tail: Promise<void> = Promise.resolve()
  private readonly active = new Map<string, number>()
  private transfer?: { id: string; cancel: AbortController; done: Promise<void> }
  private readonly engine = new Inference()
  private warmId?: string

  constructor(private cache: ModelCache | undefined, catalog: readonly LocalInstructModel[] = models) {
    this.specs = catalog
    this.entries = catalog.map(({ id, name, profile, bytes }) => ({
      id, name, profile, bytes, phase: 'checking', received: 0, removable: false, warm: false,
    }))
  }

  private inUse(id: string) {
    return (this.active.get(id) ?? 0) > 0
  }

  private async enqueue<T>(signal: AbortSignal, task: () => Promise<T>): Promise<T> {
    const previous = this.tail
    let release!: () => void
    this.tail = new Promise<void>(resolve => { release = resolve })
    let acquired = false
    try {
      await waitTurn(previous, signal)
      acquired = true
      return await task()
    } finally {
      if (acquired) release()
      else void previous.then(release)
    }
  }

  private async inspectPhase(spec: LocalInstructModel) {
    try {
      const { state, storedBytes } = await this.cache!.inspect(spec.model)
      return {
        phase: state === 'ready' ? 'ready' as const : state === 'invalid' ? 'invalid' as const : 'missing' as const,
        received: state === 'partial' ? storedBytes : 0,
      }
    } catch {
      return { phase: 'invalid' as const, received: 0 }
    }
  }

  async list() {
    if (!this.cache) return { supported: false, models: [] }
    const entries = await Promise.all(this.entries.map(async (item, index) => {
      if (item.phase !== 'downloading' && item.phase !== 'removing') {
        const previous = item.phase
        const { phase, received } = await this.inspectPhase(this.specs[index])
        if (item.phase === previous) {
          if (!(phase === 'missing' && previous === 'failed')) item.phase = phase
          item.received = received
        }
      }
      return { ...item, removable: item.phase === 'ready' && !this.inUse(item.id),
        warm: item.phase === 'ready' && this.warmId === item.id && this.engine.loaded }
    }))
    return { supported: true, models: entries }
  }

  async manage(input: { action?: unknown; id?: unknown; confirmBytes?: unknown }, signal: AbortSignal) {
    const index = this.entries.findIndex(entry => entry.id === input?.id)
    const cache = this.cache
    if (index === -1 || !cache || this.closed) throw new Error('Unknown local model')
    const item = this.entries[index]
    const spec = this.specs[index]
    const { id, bytes } = item
    if (input.action === 'warm') {
      await this.run(id, null, AbortSignal.any([signal, AbortSignal.timeout(28000)]))
    } else if (input.action === 'cancel' && this.transfer?.id === id) {
      this.transfer.cancel.abort()
      await this.transfer.done
    } else if (input.action === 'download' && !this.transfer && (item.phase === 'missing' || item.phase === 'failed')) {
      const cancel = new AbortController()
      item.phase = 'downloading'
      const done = cache.download(spec.model, {
        signal: cancel.signal,
        onProgress: ({ completedBytes }) => { item.received = completedBytes },
      }).then(() => {
        item.phase = 'ready'
        item.received = bytes
      }, () => { item.phase = cancel.signal.aborted ? 'missing' : 'failed' }).finally(() => {
        this.transfer = undefined
      })
      this.transfer = { id, cancel, done }
    } else if (input.action === 'remove' && input.confirmBytes === bytes && item.phase === 'ready' && !this.inUse(id)) {
      item.phase = 'removing'
      try {
        if (this.warmId === id) {
          await this.enqueue(signal, async () => {
            if (this.warmId === id) {
              await this.engine.stop()
              this.warmId = undefined
            }
          })
        }
        await cache.remove(spec.model, { expectedBytes: bytes, canRemove: () => !this.closed && !this.inUse(id) })
      } finally {
        const next = await this.inspectPhase(spec)
        item.phase = next.phase
        item.received = next.received
      }
    } else throw new Error('Local model operation unavailable')
    return this.list()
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

  async run(id: string, options: EditRequest | null, signal: AbortSignal) {
    signal.throwIfAborted()
    const index = this.entries.findIndex(item => item.id === id)
    const entry = this.entries[index]
    if (this.closed || !this.cache || !entry || entry.phase === 'removing' || entry.phase === 'downloading') {
      throw new Error('Local model unavailable')
    }
    this.active.set(id, (this.active.get(id) ?? 0) + 1)
    const stop = AbortSignal.any([signal, this.lifetime.signal])
    try {
      return await this.enqueue(stop, async () => {
        stop.throwIfAborted()
        if (this.closed || entry.phase === 'removing' || entry.phase === 'downloading') {
          throw new Error('Local model unavailable')
        }
        const spec = this.specs[index]
        const directory = await this.cache!.resolve(spec.model, { signal: stop })
        if (this.closed) throw new Error('Plugin disabled')
        const request = options && { ...options, profile: spec.profile }
        const answer = await this.engine.run(join(directory, spec.file), request, stop)
        this.warmId = id
        return answer
      })
    } finally {
      const left = (this.active.get(id) ?? 1) - 1
      if (left > 0) this.active.set(id, left)
      else this.active.delete(id)
    }
  }

  async close() {
    if (this.closed) return
    this.closed = true
    this.lifetime.abort()
    this.transfer?.cancel.abort()
    await Promise.all([this.transfer?.done, this.tail])
    await this.engine.stop()
  }
}

export function openLocal(ctx: Context, config: LocalConfig = {}) {
  const configured = config.dataRoot !== undefined
    ? (typeof config.dataRoot === 'string' && isAbsolute(config.dataRoot) ? config.dataRoot : undefined)
    : (process.env.DSH_HOME && isAbsolute(process.env.DSH_HOME)
      ? join(process.env.DSH_HOME, 'dictation-refine') : undefined)
  const root = configured && nativeBinding() ? normalizePrefix(configured) : undefined
  const cache = root ? createModelCache({
    root, namespace: 'models',
    sources: { huggingface: huggingFace('https://huggingface.co') },
  }) : undefined
  const local = new LocalInstructModels(cache)
  ctx.effect(() => () => local.close())
  return local
}

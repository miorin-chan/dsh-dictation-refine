import { createJsonLineWorker, type JsonLineWorker } from '@miorin/local-model-cache'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import type { LocalAccelerator } from './local-catalog.js'
import { edit, type Answer, type EditBackend, type WorkerRequest } from './local-edit.js'

export interface LlamaTarget {
  readonly binding: string
  readonly cpuBinding?: string
  readonly accelerator: LocalAccelerator
  readonly cpuOnly: boolean
}

export interface ResolveLlamaTargetOptions {
  readonly cpuOnly?: boolean
  readonly resolve?: (specifier: string) => string
}

export function resolveLlamaTarget(
  host: { readonly platform: string; readonly arch: string } = process,
  options: ResolveLlamaTargetOptions = {},
): LlamaTarget | undefined {
  if (!['linux', 'win32', 'darwin'].includes(host.platform) || !['x64', 'arm64'].includes(host.arch)) return
  const resolveSpec = options.resolve ?? ((specifier: string) => createRequire(import.meta.url).resolve(specifier))
  const tryResolve = (specifier: string) => {
    try { return resolveSpec(specifier) } catch { return undefined }
  }
  const baseSpec = `@fugood/node-llama-${host.platform}-${host.arch}`
  const cpuBinding = tryResolve(baseSpec)
  if (host.platform === 'darwin') {
    if (!cpuBinding) return undefined
    const metal = host.arch === 'arm64' && options.cpuOnly !== true
    return { binding: cpuBinding, accelerator: metal ? 'metal' : 'cpu', cpuOnly: !metal }
  }
  if (options.cpuOnly !== true) {
    const vulkanBinding = tryResolve(`${baseSpec}-vulkan`)
    if (vulkanBinding) {
      return {
        binding: vulkanBinding,
        ...(cpuBinding ? { cpuBinding } : {}),
        accelerator: 'vulkan',
        cpuOnly: false,
      }
    }
  }
  if (cpuBinding) return { binding: cpuBinding, accelerator: 'cpu', cpuOnly: true }
  return undefined
}

export function nativeBinding(): string | undefined {
  return resolveLlamaTarget()?.binding
}

export type InferenceTarget =
  | { readonly engine: 'gguf'; readonly path: string }
  | { readonly engine: 'mlx'; readonly directory: string; readonly pythonPath: string }

function cleanBaseEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const key of ['SystemRoot', 'PATH', 'TEMP', 'TMP', 'TMPDIR'] as const) {
    if (process.env[key] !== undefined) env[key] = process.env[key]
  }
  return env
}

function targetKeyOf(target: InferenceTarget): string {
  return target.engine === 'gguf' ? `gguf:${target.path}` : `mlx:${target.directory}`
}

class RejectedEdit extends Error {}

// A single isolated process owns the native context. Native diagnostics can
// include the tokens of the prompt, so captureStderr stays false.
export class Inference {
  private worker?: JsonLineWorker
  private activeKey?: string
  private busy = false
  private onExitCallback?: () => void

  get loaded(): boolean { return !!this.worker && this.worker.loaded && !this.busy }

  setOnExit(callback?: () => void) {
    this.onExitCallback = callback
  }

  isLoadedFor(pathOrTarget: string | InferenceTarget): boolean {
    const target = typeof pathOrTarget === 'string' ? { engine: 'gguf' as const, path: pathOrTarget } : pathOrTarget
    return this.loaded && this.activeKey === targetKeyOf(target)
  }

  async stop(): Promise<void> {
    const worker = this.worker
    this.worker = undefined
    this.activeKey = undefined
    if (worker) await worker.dispose()
  }

  private ensureWorker(target: InferenceTarget): JsonLineWorker {
    const key = targetKeyOf(target)
    if (this.worker && this.activeKey === key) return this.worker
    if (target.engine === 'gguf') {
      const llama = resolveLlamaTarget()
      if (!llama) throw new Error('No local inference backend')
      const workerPath = fileURLToPath(new URL('./local-worker.js', import.meta.url))
      const worker = createJsonLineWorker({
        launch: ({ cpuOnly }) => ({
          command: process.execPath,
          args: [workerPath],
          env: {
            ...cleanBaseEnv(),
            ELECTRON_RUN_AS_NODE: '1',
            DR_LLAMA_BINDING: llama.binding,
            ...(llama.cpuBinding ? { DR_LLAMA_CPU_BINDING: llama.cpuBinding } : {}),
            DR_MODEL_PATH: target.path,
            DR_GPU_LAYERS: llama.cpuOnly ? '0' : '99',
            DR_CPU_ONLY: cpuOnly ? '1' : '0',
          },
        }),
        cpuOnly: llama.cpuOnly,
        allowCpuFallback: !llama.cpuOnly,
        captureStderr: false,
        warmupTimeoutMs: 60_000,
        requestTimeoutMs: 60_000,
        softCancelTimeoutMs: 800,
        killGraceMs: 2_000,
        label: 'Local llama.cpp worker',
        onExit: () => {
          if (this.worker === worker) {
            this.worker = undefined
            this.activeKey = undefined
            this.onExitCallback?.()
          }
        },
      })
      this.worker = worker
      this.activeKey = key
      return worker
    }
    const mlxWorkerPath = fileURLToPath(new URL('../native/mlx-worker.py', import.meta.url))
    const worker = createJsonLineWorker({
      launch: () => ({
        command: target.pythonPath,
        args: ['-I', '-X', 'utf8', '-u', mlxWorkerPath],
        env: {
          ...cleanBaseEnv(),
          HF_HUB_OFFLINE: '1',
          TRANSFORMERS_OFFLINE: '1',
          DR_MODEL_DIR: target.directory,
        },
      }),
      captureStderr: false,
      warmupTimeoutMs: 120_000,
      requestTimeoutMs: 60_000,
      softCancelTimeoutMs: 0,
      killGraceMs: 3_000,
      label: 'Local MLX worker',
      onExit: () => {
        if (this.worker === worker) {
          this.worker = undefined
          this.activeKey = undefined
          this.onExitCallback?.()
        }
      },
    })
    this.worker = worker
    this.activeKey = key
    return worker
  }

  async run(pathOrTarget: string | InferenceTarget, request: WorkerRequest | null, signal: AbortSignal): Promise<Answer> {
    signal.throwIfAborted()
    if (this.busy) throw new Error('Local model busy')
    const target = typeof pathOrTarget === 'string' ? { engine: 'gguf' as const, path: pathOrTarget } : pathOrTarget
    const key = targetKeyOf(target)
    this.busy = true
    try {
      if (this.activeKey !== key) await this.stop()
      signal.throwIfAborted()
      const worker = this.ensureWorker(target)
      if (target.engine === 'mlx') {
        await worker.ensureStarted(signal)
        if (!request) return { text: '', prefixCount: 0 }
        const backend: EditBackend = {
          async countChatTokens(messages) {
            try {
              const reply = await worker.request<{ tokens?: unknown; rejected?: boolean }>(
                { type: 'count', messages },
                signal,
              )
              if (reply.rejected === true) return undefined
              return typeof reply.tokens === 'number' && Number.isInteger(reply.tokens) && reply.tokens > 0
                ? reply.tokens
                : undefined
            } catch {
              signal.throwIfAborted()
              return undefined
            }
          },
          async completeChat(messages, maxTokens) {
            const reply = await worker.request<{
              text?: unknown
              stoppedEos?: unknown
              stoppedLimited?: unknown
              rejected?: boolean
            }>({ type: 'complete', messages, maxTokens }, signal)
            if (reply.rejected === true || typeof reply.text !== 'string') {
              throw new RejectedEdit('Local inference failed')
            }
            return {
              text: reply.text,
              stopped_eos: reply.stoppedEos === true,
              stopped_limited: reply.stoppedLimited === true,
              context_full: false,
              interrupted: false,
              truncated: false,
            }
          },
        }
        try {
          const answer = await edit(backend, request)
          signal.throwIfAborted()
          return answer
        } catch (error) {
          if (signal.aborted) throw error
          throw new RejectedEdit('Local inference failed')
        }
      }
      const reply = await worker.request<{ text?: unknown; prefixCount?: unknown; rejected?: boolean }>(
        { request },
        signal,
      )
      signal.throwIfAborted()
      if (reply.rejected === true) throw new RejectedEdit('Local inference failed')
      if (typeof reply.text === 'string' && typeof reply.prefixCount === 'number'
        && Number.isInteger(reply.prefixCount) && reply.prefixCount >= 0
        && reply.prefixCount <= (request?.prefixes.length ?? 0)) {
        return { text: reply.text, prefixCount: reply.prefixCount }
      }
      throw new Error('Local inference failed')
    } catch (error) {
      // Preserve the warm child on logical rejection or soft-cancelled requests.
      if (!(error instanceof RejectedEdit) && !(signal.aborted && this.worker?.loaded)) {
        await this.stop()
      }
      throw error
    } finally {
      this.busy = false
    }
  }
}

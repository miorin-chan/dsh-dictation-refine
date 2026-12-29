import { createRequire } from 'node:module'
import { availableParallelism } from 'node:os'
import { createInterface } from 'node:readline'
import { contextSize, edit, type WorkerRequest } from './local-edit.js'

// Stdout is reserved strictly for the UTF-8 JSON-lines protocol.
console.log = (...args: unknown[]) => { console.error(...args) }

function send(message: Record<string, unknown>) {
  process.stdout.write(`${JSON.stringify(message)}\n`)
}

const binding = process.env.DR_LLAMA_BINDING
const cpuBinding = process.env.DR_LLAMA_CPU_BINDING
const model = process.env.DR_MODEL_PATH
const cpuOnly = process.env.DR_CPU_ONLY === '1'
if (!binding || !model) throw new Error('DR_LLAMA_BINDING and DR_MODEL_PATH are required')

const req = createRequire(import.meta.url)
const base = { model, n_ctx: contextSize, n_threads: Math.min(6, availableParallelism()), ctx_shift: false }
const gpuLayers = !cpuOnly && (process.env.DR_GPU_LAYERS === '99' || (process.platform === 'darwin' && process.arch === 'arm64')) ? 99 : 0

function createContext(bindingPath: string, layers: number) {
  const { LlamaContext } = req(bindingPath) as { LlamaContext: new (options: Record<string, unknown>, onLog: () => void) => {
    stopCompletion?(): void
    releaseSync?(): void
  } & Parameters<typeof edit>[0] }
  try {
    return new LlamaContext(
      { ...base, n_gpu_layers: layers, spec_type: 'ngram-simple', spec_draft_n_max: 16, spec_draft_n_min: 1 },
      () => {},
    )
  } catch {
    return new LlamaContext({ ...base, n_gpu_layers: layers }, () => {})
  }
}

let context: ReturnType<typeof createContext>
if (gpuLayers > 0) {
  try {
    context = createContext(binding, gpuLayers)
  } catch {
    context = createContext(cpuBinding ?? binding, 0)
  }
} else {
  context = createContext(cpuBinding ?? binding, 0)
}

send({ type: 'ready' })

const lines = createInterface({ input: process.stdin })
const cancelledIds = new Set<string>()
let activeId: string | undefined
let queue = Promise.resolve()

lines.on('line', line => {
  let msg: { id?: unknown; type?: unknown; request?: WorkerRequest | null }
  try { msg = JSON.parse(line) as typeof msg } catch { return }
  if (typeof msg?.id !== 'string') return
  const id = msg.id
  if (msg.type === 'cancel') {
    cancelledIds.add(id)
    if (activeId === id) {
      try { context.stopCompletion?.() } catch { /* ignore */ }
    }
    return
  }
  queue = queue.then(async () => {
    if (cancelledIds.delete(id)) {
      send({ id, cancelled: true })
      return
    }
    activeId = id
    try {
      if (msg.request == null) {
        send({ id, text: '', prefixCount: 0 })
        return
      }
      const result = await edit(context, msg.request)
      if (cancelledIds.delete(id)) {
        send({ id, cancelled: true })
        return
      }
      send({ id, ...result })
    } catch {
      if (cancelledIds.delete(id)) send({ id, cancelled: true })
      else send({ id, rejected: true })
    } finally {
      activeId = undefined
    }
  })
})

lines.once('close', () => {
  void queue.then(() => {
    try { context.releaseSync?.() } catch { /* ignore */ }
  })
})

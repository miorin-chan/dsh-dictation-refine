import { createRequire } from 'node:module'
import { availableParallelism } from 'node:os'
import { contextSize, edit, type WorkerRequest } from './local-edit.js'

// The platform packages ship the same Node-API interface. Only the macOS arm64
// default build includes Metal; fall back to CPU when no GPU device is available.
const [binding, model] = process.argv.slice(2)
const { LlamaContext } = createRequire(import.meta.url)(binding)
const base = { model, n_ctx: contextSize, n_threads: Math.min(6, availableParallelism()), ctx_shift: false }
const gpuLayers = process.platform === 'darwin' && process.arch === 'arm64' ? 99 : 0
let context: InstanceType<typeof LlamaContext>
try {
  context = new LlamaContext({ ...base, n_gpu_layers: gpuLayers }, () => {})
} catch (error) {
  if (!gpuLayers) throw error
  context = new LlamaContext({ ...base, n_gpu_layers: 0 }, () => {})
}
process.on('disconnect', () => process.exit())
process.on('message', async ({ request }: { request: WorkerRequest | null }) => {
  if (!request) return process.send?.({ text: '', prefixCount: 0 })
  try {
    const result = await edit(context, request)
    process.send?.(result)
  } catch { process.send?.({ rejected: true }) }
})

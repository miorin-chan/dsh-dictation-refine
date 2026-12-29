import { fork, type ChildProcess } from 'node:child_process'
import { createRequire } from 'node:module'
import type { Answer, WorkerRequest } from './local-edit.js'

export function nativeBinding() {
  if (!['linux', 'win32', 'darwin'].includes(process.platform) || !['x64', 'arm64'].includes(process.arch)) return
  try { return createRequire(import.meta.url).resolve(`@fugood/node-llama-${process.platform}-${process.arch}`) }
  catch { return undefined }
}

class RejectedEdit extends Error {}
type WorkerReply = Answer | { rejected: true }

// A single isolated process owns the native context. Native diagnostics can
// include the tokens of the prompt, so neither output stream reaches Host logs.
export class Inference {
  private child?: ChildProcess
  private path?: string
  private timer?: NodeJS.Timeout
  private busy = false

  get loaded() { return !!this.child && !this.busy }

  async stop() {
    clearTimeout(this.timer)
    const child = this.child
    this.child = undefined
    if (!child || child.exitCode != null || child.signalCode != null) return
    await new Promise<void>(resolve => {
      child.once('close', () => resolve())
      child.kill('SIGKILL')
    })
  }

  async run(path: string, request: WorkerRequest | null, signal: AbortSignal): Promise<Answer> {
    signal.throwIfAborted()
    if (this.busy) throw new Error('Local model busy')
    this.busy = true
    clearTimeout(this.timer)
    try {
      if (this.path !== path) await this.stop()
      signal.throwIfAborted()
      if (!this.child) {
        const binding = nativeBinding()
        if (!binding) throw new Error('No local inference backend')
        const child = fork(new URL('./local-worker.js', import.meta.url), [binding, path], {
          execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc'], windowsHide: true,
          env: { ELECTRON_RUN_AS_NODE: '1', SystemRoot: process.env.SystemRoot, PATH: process.env.PATH,
            TEMP: process.env.TEMP, TMP: process.env.TMP, TMPDIR: process.env.TMPDIR },
        })
        this.child = child
        this.path = path
        child.once('close', () => { if (this.child === child) this.child = undefined })
      }
      const child = this.child
      const answer = await new Promise<Answer>((resolve, reject) => {
        function finish(value?: WorkerReply) {
          signal.removeEventListener('abort', failed)
          child.off('message', finish).off('close', failed).off('error', failed)
          if (value && 'text' in value && typeof value.text === 'string' && Number.isInteger(value.prefixCount)
            && value.prefixCount >= 0 && value.prefixCount <= (request?.prefixes.length ?? 0)) resolve(value)
          else if (value && 'rejected' in value && value.rejected === true && !signal.aborted) reject(new RejectedEdit('Local inference failed'))
          else reject(new Error('Local inference failed'))
        }
        function failed() { finish() }
        child.once('message', finish).once('close', failed).once('error', failed)
        signal.addEventListener('abort', failed, { once: true })
        child.send({ request }, err => { if (err) failed() })
      })
      signal.throwIfAborted()
      this.timer = setTimeout(() => void this.stop(), 180_000).unref()
      return answer
    } catch (error) {
      if (error instanceof RejectedEdit && !signal.aborted && this.child) {
        this.timer = setTimeout(() => void this.stop(), 180_000).unref()
      } else await this.stop()
      throw error
    } finally { this.busy = false }
  }
}

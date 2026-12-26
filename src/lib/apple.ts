import childProcess, { type ChildProcessByStdio } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { constants, readFileSync } from 'node:fs'
import { access, mkdir, rename, unlink } from 'node:fs/promises'
import os from 'node:os'
import { isAbsolute, join } from 'node:path'
import type { Readable, Writable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { isAppleReason, type AppleReason } from './preferences.js'
import { frameTranscript, polishExample } from './polish.js'

export interface AppleStatus {
  available: boolean
  reason?: AppleReason
}

export interface AppleBridge {
  probe(signal: AbortSignal, options?: { fresh?: boolean }): Promise<AppleStatus>
  polish(text: string, instructions: string, signal: AbortSignal, prefixes?: readonly string[]): Promise<AppleEdit | undefined>
  warm(): void
  dispose(): Promise<void>
}

interface AppleEdit { text: string; prefixCount: number }

interface HelperReply {
  id?: unknown
  ok?: unknown
  available?: unknown
  reason?: unknown
  text?: unknown
  prefixCount?: unknown
  code?: unknown
}

interface Worker {
  child: ChildProcessByStdio<Writable, Readable, null>
  pending?: { id: number; resolve(reply: HelperReply): void; reject(error: Error): void }
  closed: Promise<void>
  alive: boolean
}

const sourcePath = fileURLToPath(new URL('../native/apple-helper.swift', import.meta.url))
const sourceText = readFileSync(sourcePath, 'utf8')
const IDLE_MS = 180_000
const PROBE_TTL_MS = 30_000

export function isMacHost() {
  return os.platform() === 'darwin'
}

function darwinMajor() {
  return Number.parseInt(os.release(), 10)
}

function cleanEnv() {
  return { PATH: '/usr/bin:/bin', HOME: os.homedir(), TMPDIR: os.tmpdir() }
}

function resolveCacheDir(cacheDir?: string) {
  if (cacheDir && isAbsolute(cacheDir)) return cacheDir
  const home = process.env.DSH_HOME
  return home && isAbsolute(home) ? join(home, 'dictation-refine', 'apple-helper') : join(os.tmpdir(), 'dsh-dictation-refine-apple')
}

function isBadBinary(error: unknown) {
  const code = (error as NodeJS.ErrnoException | null)?.code
  return code === 'ENOENT' || code === 'ENOEXEC' || code === 'EACCES'
}

async function cancellable<T>(signal: AbortSignal, promise: Promise<T>): Promise<T> {
  signal.throwIfAborted()
  let abort: () => void
  const cancelled = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
  })
  try {
    const result = await Promise.race([promise, cancelled])
    signal.throwIfAborted()
    return result
  } finally {
    signal.removeEventListener('abort', abort!)
  }
}

function parseProbe(raw: unknown): AppleStatus {
  const reply = raw as HelperReply | null
  if (reply?.ok !== true || typeof reply.available !== 'boolean') return { available: false, reason: 'unavailable' }
  return reply.available ? { available: true } : { available: false, reason: isAppleReason(reply.reason) ? reply.reason : 'unavailable' }
}

function execCheck(file: string, args: string[], signal: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    childProcess.execFile(file, args, {
      cwd: '/', signal, killSignal: 'SIGKILL', env: cleanEnv(), maxBuffer: 65_536,
    }, (error, stdout) => error ? reject(error) : resolve(stdout))
  })
}

export function createAppleBridge(options: { cacheDir?: string } = {}): AppleBridge {
  const disposed = new AbortController()
  let cachedBinary: string | undefined
  let building: Promise<string | undefined> | undefined
  let cachedStatus: { value: AppleStatus; until: number } | undefined
  let probing: Promise<AppleStatus> | undefined
  let worker: Worker | undefined
  let tail: Promise<void> = Promise.resolve()
  let idleTimer: NodeJS.Timeout | undefined
  let nextId = 1

  function setStatus(value: AppleStatus, ttl = PROBE_TTL_MS) {
    if (!disposed.signal.aborted) {
      cachedStatus = { value, until: value.reason === 'deviceNotEligible' ? Infinity : Date.now() + ttl }
    }
    return value
  }

  function clearIdle() {
    if (idleTimer) { clearTimeout(idleTimer); idleTimer = undefined }
  }

  function scheduleIdle() {
    clearIdle()
    if (!worker?.alive || disposed.signal.aborted) return
    idleTimer = setTimeout(() => { void stopWorker(worker, true) }, IDLE_MS)
    idleTimer.unref?.()
  }

  async function stopWorker(target = worker, graceful = false) {
    if (!target) return
    if (worker === target) { clearIdle(); worker = undefined }
    if (!target.alive) return target.closed
    try {
      if (graceful && !target.pending) target.child.stdin.end()
      else target.child.kill('SIGKILL')
    } catch { /* ignore */ }
    await target.closed
  }

  function startWorker(bin: string): Worker {
    const child = childProcess.spawn(bin, [], { cwd: '/', stdio: ['pipe', 'pipe', 'ignore'], env: cleanEnv() })
    let done!: () => void
    const closed = new Promise<void>(resolve => { done = resolve })
    const entry: Worker = { child, closed, alive: true }
    let buffer = ''
    const fail = (error: Error) => { const pending = entry.pending; entry.pending = undefined; pending?.reject(error) }
    const finish = (error: Error) => {
      entry.alive = false
      if (worker === entry) { clearIdle(); worker = undefined }
      fail(error)
      done()
    }
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      buffer += chunk
      for (let nl = buffer.indexOf('\n'); nl >= 0; nl = buffer.indexOf('\n')) {
        const line = buffer.slice(0, nl).trim()
        buffer = buffer.slice(nl + 1)
        if (!line || !entry.pending) continue
        try {
          const reply = JSON.parse(line) as HelperReply
          if (reply.id === entry.pending.id) { const p = entry.pending; entry.pending = undefined; p.resolve(reply) }
        } catch {
          fail(new Error('Invalid Apple helper response'))
          void stopWorker(entry)
        }
      }
    })
    child.stdout.once('error', fail)
    // Suppress unhandled EPIPE; child 'error' or 'close' reports the true failure.
    child.stdin.on('error', () => {})
    child.once('error', finish)
    child.once('close', () => finish(new Error('Apple helper exited')))
    return worker = entry
  }

  function requestPolish(entry: Worker, text: string, instructions: string, signal: AbortSignal, prefixes: readonly string[]): Promise<HelperReply> {
    signal.throwIfAborted()
    const id = nextId++
    return new Promise<HelperReply>((resolve, reject) => {
      const onAbort = () => {
        if (entry.pending?.id === id) entry.pending = undefined
        void stopWorker(entry)
        reject(signal.reason)
      }
      entry.pending = {
        id,
        resolve(reply) { signal.removeEventListener('abort', onAbort); resolve(reply) },
        reject(error) { signal.removeEventListener('abort', onAbort); reject(error) },
      }
      signal.addEventListener('abort', onAbort, { once: true })
      const payload = {
        id,
        text,
        framedText: frameTranscript(text).prompt,
        instructions,
        prefixes,
        example: polishExample(text),
      }
      entry.child.stdin.write(`${JSON.stringify(payload)}\n`, error => {
        if (error && entry.pending?.id === id && (error as NodeJS.ErrnoException).code !== 'EPIPE') {
          entry.pending = undefined
          signal.removeEventListener('abort', onAbort)
          void stopWorker(entry)
          reject(error)
        }
      })
    })
  }

  async function compileBinary(dir: string, target: string): Promise<string | undefined> {
    const deadline = AbortSignal.any([disposed.signal, AbortSignal.timeout(25_000)])
    const tmpBin = join(dir, `.helper-${process.pid}-${randomUUID()}.tmp`)
    try {
      // Avoid triggering macOS's GUI developer-tools installer when CLT is absent.
      await execCheck('/usr/bin/xcode-select', ['-p'], deadline)
      await mkdir(dir, { recursive: true, mode: 0o700 })
      const cache = join(os.tmpdir(), 'dsh-dictation-foundation-models')
      await execCheck('/usr/bin/swiftc', ['-O', '-module-cache-path', cache, sourcePath, '-o', tmpBin], deadline)
      if (deadline.aborted) { await unlink(tmpBin).catch(() => {}); return undefined }
      await rename(tmpBin, target)
      return cachedBinary = target
    } catch {
      await unlink(tmpBin).catch(() => {})
      return undefined
    }
  }

  async function ensureBinary(signal: AbortSignal): Promise<string | undefined> {
    signal.throwIfAborted()
    const dir = resolveCacheDir(options.cacheDir)
    const hash = createHash('sha256').update(sourceText).update('\0').update(String(darwinMajor())).update('\0').update(process.arch).digest('hex').slice(0, 16)
    const target = join(dir, `helper-${hash}`)
    if (cachedBinary === target) return target
    try { await access(target, constants.X_OK); return cachedBinary = target } catch { /* compile below */ }
    if (!building) {
      const pending = compileBinary(dir, target).finally(() => { if (building === pending) building = undefined })
      building = pending
    }
    return cancellable(signal, building)
  }

  async function withBinary<T>(deadline: AbortSignal, run: (bin: string) => Promise<T>, onMissing: () => T, onError: () => T): Promise<T> {
    for (let attempt = 0; attempt < 2; attempt++) {
      const bin = await ensureBinary(deadline).catch(() => undefined)
      if (deadline.aborted) return onError()
      if (!bin) { setStatus({ available: false, reason: 'noToolchain' }); return onMissing() }
      try {
        return await run(bin)
      } catch (error) {
        if (attempt === 0 && !deadline.aborted && isBadBinary(error)) {
          if (cachedBinary === bin) cachedBinary = undefined
          await unlink(bin).catch(() => {})
          continue
        }
        return onError()
      }
    }
    return onError()
  }

  async function probe(signal: AbortSignal, opts?: { fresh?: boolean }): Promise<AppleStatus> {
    signal.throwIfAborted()
    if (!isMacHost()) return { available: false }
    if (darwinMajor() < 25) return { available: false, reason: 'unsupportedOS' }
    if (cachedStatus?.value.reason === 'deviceNotEligible') return cachedStatus.value
    if (!opts?.fresh && cachedStatus && Date.now() < cachedStatus.until) return cachedStatus.value
    if (!probing) {
      const deadline = AbortSignal.any([disposed.signal, AbortSignal.timeout(30_000)])
      const pending = withBinary(
        deadline,
        async bin => setStatus(parseProbe(JSON.parse((await execCheck(bin, ['--probe'], AbortSignal.any([deadline, AbortSignal.timeout(5_000)]))).trim()))),
        () => ({ available: false, reason: 'noToolchain' as const }),
        () => deadline.aborted ? { available: false, reason: 'unavailable' as const } : setStatus({ available: false, reason: 'unavailable' }, 5_000),
      ).finally(() => { if (probing === pending) probing = undefined })
      probing = pending
    }
    return cancellable(signal, probing)
  }

  async function polish(text: string, instructions: string, signal: AbortSignal, prefixes: readonly string[] = []): Promise<AppleEdit | undefined> {
    signal.throwIfAborted()
    if (!text.trim() || !instructions.trim() || !isMacHost() || darwinMajor() < 25) return
    if (cachedStatus?.value.reason === 'deviceNotEligible') return
    const previous = tail
    let release!: () => void
    tail = new Promise<void>(resolve => { release = resolve })
    try {
      await cancellable(signal, previous)
      const deadline = AbortSignal.any([signal, disposed.signal, AbortSignal.timeout(16_000)])
      return await withBinary<AppleEdit | undefined>(deadline, async bin => {
        clearIdle()
        try {
          const reply = await requestPolish(worker?.alive ? worker : startWorker(bin), text, instructions, deadline, prefixes)
          if (reply.ok === true && typeof reply.text === 'string' && reply.text.trim() && typeof reply.prefixCount === 'number') {
            setStatus({ available: true })
            return { text: reply.text, prefixCount: reply.prefixCount }
          }
          if (reply.code === 'unavailable') cachedStatus = undefined
          return undefined
        } finally {
          scheduleIdle()
        }
      }, () => undefined, () => undefined)
    } catch {
      // Never surface diagnostics, input or generated text on a failed request.
      return undefined
    } finally {
      release()
      signal.throwIfAborted()
    }
  }

  function warm() {
    if (isMacHost() && darwinMajor() >= 25 && !disposed.signal.aborted) void ensureBinary(disposed.signal).catch(() => {})
  }

  async function dispose() {
    disposed.abort()
    clearIdle()
    await stopWorker(worker, false)
  }

  return { probe, polish, warm, dispose }
}

import childProcess from 'node:child_process'
import os from 'node:os'
import { join } from 'node:path'

// Only the fixed program reaches argv and the compiler cache. Use a fresh
// on-device session for each recording, without a transcript, tools or history.
const program = `
import Foundation
#if canImport(FoundationModels)
import FoundationModels
struct Request: Decodable { let text: String; let instructions: String }
if #available(macOS 26.0, *) {
    let model = SystemLanguageModel.default
    guard model.isAvailable, model.supportsLocale(Locale(identifier: "zh-Hans")) else { exit(1) }
    let input = FileHandle.standardInput.readDataToEndOfFile()
    if input.isEmpty { print("true"); exit(0) }
    do {
        let request = try JSONDecoder().decode(Request.self, from: input)
        let session = LanguageModelSession(model: model, instructions: request.instructions)
        let options = GenerationOptions(sampling: .greedy)
        let response = try await session.respond(to: request.text, options: options)
        FileHandle.standardOutput.write(try JSONEncoder().encode(response.content))
    } catch { exit(1) }
}
#endif
`

export function isMacHost() {
  return os.platform() === 'darwin'
}

async function run(input: string, signal: AbortSignal): Promise<unknown> {
  signal.throwIfAborted()
  if (!isMacHost() || Number.parseInt(os.release(), 10) < 25) return
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(input ? 16000 : 5000)])
  const options = {
    cwd: '/', signal: deadline, killSignal: 'SIGKILL' as const,
    env: { PATH: '/usr/bin:/bin', HOME: os.homedir(), TMPDIR: os.tmpdir() },
  }
  try {
    // Avoid the developer-tools installation dialog on machines without Swift.
    const selected = await new Promise<boolean>(resolve => {
      childProcess.execFile('/usr/bin/xcode-select', ['-p'], options, error => resolve(!error))
    })
    if (!selected || deadline.aborted) return
    const cache = join(os.tmpdir(), 'dsh-dictation-foundation-models')
    const output = await new Promise<string>((resolve, reject) => {
      const child = childProcess.spawn('/usr/bin/swift', ['-module-cache-path', cache, '-e', program], {
        ...options, stdio: ['pipe', 'pipe', 'ignore'],
      })
      let result = ''
      child.once('error', reject)
      child.once('close', code => resolve(code === 0 ? result : ''))
      child.stdout.setEncoding('utf8').on('data', chunk => { result += chunk })
      child.stdout.once('error', reject)
      // Unavailable models and older SDKs can exit before reading stdin.
      child.stdin.once('error', () => child.kill('SIGKILL'))
      child.stdin.end(input)
    })
    if (output && !deadline.aborted) return JSON.parse(output)
  } catch {
    // Never surface diagnostics, input or generated text on a failed request.
  } finally {
    signal.throwIfAborted()
  }
}

export async function appleAvailable(signal: AbortSignal): Promise<boolean> {
  return await run('', signal) === true
}

export async function polishApple(text: string, instructions: string, signal: AbortSignal): Promise<string> {
  signal.throwIfAborted()
  if (!text.trim() || !instructions.trim()) return ''
  const response = await run(JSON.stringify({ text, instructions }), signal)
  return typeof response === 'string' && response.trim() ? response : ''
}

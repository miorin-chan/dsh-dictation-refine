import type { Profile } from './local-catalog.js'

export interface EditEnvelope {
  readonly framedText: string
  readonly example?: { readonly prompt: string; readonly response: string }
}
export interface EditRequest {
  text: string
  instructions: string
  prefixes: readonly string[]
  envelope?: EditEnvelope
}
export type WorkerRequest = EditRequest & { readonly profile: Profile }
export interface Answer { text: string; prefixCount: number }

export const contextSize = 4096
const outputSize = 2048
const chatOptions = { enable_thinking: false, tool_choice: 'none' } as const
const acknowledgement = 'OK'
const protocolTag = /<\/?(?:KEY|think|glossary|br)\s*\/?>/iu

interface Result {
  text: string
  stopped_eos: boolean
  stopped_limited: boolean
  context_full: boolean
  interrupted: boolean
  truncated: boolean
}

type Messages = { role: 'system' | 'user' | 'assistant'; content: string }[]
interface NativeContext {
  getFormattedChat(messages: Messages, template: string, options: typeof chatOptions): { prompt: string }
  tokenize(prompt: string): Promise<{ tokens: Int32Array; has_media: boolean }>
  completion(options: typeof chatOptions & { messages: Messages; n_predict: number; temperature: number },
    onToken: () => void): Promise<Result>
  clearCache(clearData: boolean): void
}

export function validInput(text: string, instructions: string) {
  return text.length + instructions.length <= 32768 && !/<\|(?:im_start|im_end|endoftext)\|>/.test(text + instructions)
}

export function validEnvelope(envelope: unknown, instructions: string): envelope is EditEnvelope {
  if (!envelope || typeof envelope !== 'object') return false
  const { framedText, example } = envelope as { framedText?: unknown; example?: unknown }
  if (typeof framedText !== 'string' || !framedText.trim() || !validInput(framedText, instructions)) return false
  if (example === undefined) return true
  if (!example || typeof example !== 'object') return false
  const { prompt, response } = example as { prompt?: unknown; response?: unknown }
  return typeof prompt === 'string' && !!prompt.trim()
    && typeof response === 'string' && !!response.trim()
    && validInput(framedText + prompt + response, instructions)
}

async function tokenCount(context: NativeContext, messages: Messages, profile: Profile) {
  try {
    const { prompt } = context.getFormattedChat(messages, '', chatOptions)
    if (typeof prompt !== 'string' || !prompt) return
    const { tokens, has_media } = await context.tokenize(prompt)
    if (has_media === false && tokens instanceof Int32Array && tokens.length) {
      // llama.node 1.8 counts one more prompt token at generation time for this GGUF.
      return tokens.length + (profile === 'agenticAsr' ? 1 : 0)
    }
  } catch { /* An unavailable tokenizer disables optional context only. */ }
}

async function select(context: NativeContext, { text, instructions, prefixes, envelope, profile }: WorkerRequest) {
  const system = profile === 'agenticAsr'
    ? instructions + '\n如有易错专名，在正文末尾用 <KEY>[名称一、名称二] 列出，否则省略。'
    : instructions
  if (!validInput(text, system)) throw new Error('Invalid input')
  // These dictation models transcribe framing instructions and reference headers
  // if they share the final turn. Keep that turn exclusively for the speaker.
  const example = profile === 'raccoon' ? undefined : envelope?.example
  let history: Messages = [{ role: 'system', content: system }]
  const transcript = { role: 'user', content: text } as const

  let base: number | undefined
  if (example && validInput(text + example.prompt + example.response, system)) {
    const turns: Messages = [...history, { role: 'user', content: example.prompt }, { role: 'assistant', content: example.response }]
    const count = await tokenCount(context, [...turns, transcript], profile)
    if (count !== undefined && count + outputSize <= contextSize) {
      history = turns
      base = count
    }
  }
  const original = { messages: [...history, transcript], prefixCount: 0 }
  if (!prefixes.length) return original
  base ??= await tokenCount(context, original.messages, profile)
  if (base === undefined) return original
  if (base >= contextSize) throw new Error('Local input too long')
  const historyText = history.map(m => m.content).join('') + acknowledgement
  // A longer reference block need not tokenize to more tokens.
  for (let i = prefixes.length; i > 0; i--) {
    const prefix = prefixes[i - 1]
    if (!validInput(prefix + text, historyText)) continue
    const candidate: Messages = [...history, { role: 'user', content: prefix },
      { role: 'assistant', content: acknowledgement }, transcript]
    const count = await tokenCount(context, candidate, profile)
    if (count === undefined) return original
    if (count + outputSize <= contextSize) return { messages: candidate, prefixCount: i }
  }
  return original
}

export async function edit(context: NativeContext, request: WorkerRequest): Promise<Answer> {
  // A literal tag in the draft is indistinguishable from a generated annotation.
  if (protocolTag.test(request.text)) return { text: request.text, prefixCount: 0 }
  const { messages, prefixCount } = await select(context, request)
  let result: Result
  try {
    result = await context.completion({ messages, ...chatOptions, n_predict: outputSize, temperature: 0 }, () => {})
  } finally {
    context.clearCache(true)
  }
  const suffix = request.profile === 'agenticAsr' && /<KEY>\s*\[[^\[\]\r\n]*\]\s*$/u.exec(result.text)
  const text = suffix ? result.text.slice(0, suffix.index).trimEnd() : result.text
  if (result.stopped_limited || result.truncated || result.context_full || result.interrupted
    || !result.stopped_eos || !text.trim() || protocolTag.test(text)) throw new Error('Incomplete local edit')
  if (prefixCount && text.trim() === acknowledgement) return { text: request.text, prefixCount }
  return { text, prefixCount }
}

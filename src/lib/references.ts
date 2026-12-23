import type { Context } from '@deepseek-ai/cordis'
import { useChinese } from './polish.js'
import type { AcronymCatalogueLike } from './pipeline.js'

type Source = 'workspace' | 'global'
interface Match { from: string; to: string; source: Source }
interface Vocabulary { text: string; source: Source }
export interface PersonalReferences {
  match(text: string): readonly Match[]
  vocabulary: readonly Vocabulary[]
}

declare module '@deepseek-ai/cordis' {
  interface Events {
    'miorin/draft-glossary/personal-references'(sessionId: string, signal?: AbortSignal, workspaceId?: string): Promise<PersonalReferences | undefined>
    'miorin/draft-glossary/acronyms'(sessionId: string, signal?: AbortSignal, workspaceId?: string): Promise<AcronymCatalogueLike | undefined>
  }
}

const limit = 512
const scopes = ['workspace', 'global'] as const

function valid(value: string) {
  return typeof value === 'string' && value.length <= limit && !!value.trim()
    && !/[\p{Cc}\p{Cs}\u2028\u2029]|<\|(?:im_start|im_end|endoftext)\|>/u.test(value)
}

// A prefix is a complete piece of user data. Index k - 1 holds k references,
// so a backend can choose a smaller request without parsing glossary data.
export function referencePrefixes(text: string, refs: PersonalReferences): string[] {
  const matches = refs.match(text)
  if (!Array.isArray(matches) || !Array.isArray(refs.vocabulary)) return []
  const chinese = useChinese(text)
  const pairs: [string, string][] = []
  const words: string[] = []
  const prefixes: string[] = []
  const targets = new Set<string>()
  const seen = new Set<string>()
  function append() {
    const data = { ...(pairs.length && { matches: pairs }), ...(words.length && { vocabulary: words }) }
    const prefix = chinese
      ? `纠正语音识别错误。matches 中每对是[疑似误听,建议写法]。逐处判断，原意合理则保留。vocabulary 仅供核对专名。只输出整理后的原文。\n${JSON.stringify(data)}\n口述原文\n`
      : `Correct transcription errors. Each match is [possible error, suggestion]. Keep valid uses. Check names against vocabulary. Output only the edited transcript.\n${JSON.stringify(data)}\nTranscript\n`
    if (Buffer.byteLength(prefix) > limit) return false
    prefixes.push(prefix)
    return true
  }
  for (const scope of scopes) {
    for (const { from, to, source } of matches) {
      if (source !== scope || !valid(from) || !valid(to) || from === to || seen.has(from) || !text.includes(from)) continue
      seen.add(from)
      pairs.push([from, to])
      if (append()) targets.add(to)
      else pairs.pop()
    }
  }
  for (const scope of scopes) {
    let remaining = scope === 'workspace' ? 8 : Math.min(2, 8 - words.length)
    for (const { text: word, source } of refs.vocabulary) {
      if (!remaining) break
      if (source !== scope || !valid(word) || targets.has(word)) continue
      words.push(word)
      if (append()) { targets.add(word); remaining-- }
      else words.pop()
    }
  }
  return prefixes
}

// Small models sometimes copy the reference block into the draft. Reject
// the completion rather than trying to remove part of the user's speech.
export function echoedReferences(output: string, original: string, prefix: string) {
  const [header, data, title] = prefix.split('\n')
  const { matches = [] } = JSON.parse(data) as { matches?: [string, string][] }
  const markers = [header, data, `${title}\n`, ...matches.flatMap(pair => [JSON.stringify(pair), `[${pair.join(',')}]`])]
  return markers.some(marker => output.includes(marker) && !original.includes(marker))
    || (/"(?:matches|vocabulary)"\s*:\s*\[/.test(output) && !/"(?:matches|vocabulary)"\s*:\s*\[/.test(original))
}

async function lookupTimed<T>(signal: AbortSignal, run: (stop: AbortSignal) => Promise<T>): Promise<T | undefined> {
  const stop = AbortSignal.any([signal, AbortSignal.timeout(150)])
  let cancel: () => void
  const timeout = new Promise<undefined>(resolve => {
    cancel = () => resolve(undefined)
    stop.addEventListener('abort', cancel, { once: true })
  })
  try {
    stop.throwIfAborted()
    const result = await Promise.race([timeout, run(stop)])
    return stop.aborted ? undefined : result
  } catch {
    return undefined
  } finally {
    stop.removeEventListener('abort', cancel!)
  }
}

// Optional storage must leave time for the actual edit, even if a listener
// ignores cancellation. Never pass the transcript into a Cordis event.
export async function lookupPrefixes(ctx: Context, text: string, sessionId: string, signal: AbortSignal, workspaceId?: string) {
  const refs = await lookupTimed(signal, stop => ctx.serial('miorin/draft-glossary/personal-references', sessionId, stop, workspaceId))
  return refs ? referencePrefixes(text, refs) : []
}

/** Read the scoped read-only acronym catalogue from Draft Glossary without passing the transcript. */
export async function lookupAcronyms(
  ctx: Context,
  sessionId: string,
  signal: AbortSignal,
  workspaceId?: string,
): Promise<AcronymCatalogueLike | undefined> {
  const cat = await lookupTimed(signal, stop => ctx.serial('miorin/draft-glossary/acronyms', sessionId, stop, workspaceId))
  return cat && Array.isArray(cat.entries) ? cat : undefined
}

import type { Context } from '@deepseek-ai/cordis'
import { resolveDefaultAcronyms } from '@miorin/cs-ai-acronyms'
import type { AcronymView } from '@miorin/text-morphisms/core'
import type { GlossaryRequest, GlossaryViews, PersonalReferences } from '@miorin/text-morphisms/glossary'
import { useChinese } from './polish.js'

declare module '@deepseek-ai/cordis' {
  interface Events {
    'miorin/glossary/resolve'(request: GlossaryRequest, signal: AbortSignal): Promise<GlossaryViews | undefined>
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

let publicView: AcronymView | undefined

// Only absence selects public defaults. An unavailable provider may own muted terms.
export async function lookupGlossary(ctx: Context, request: GlossaryRequest, signal: AbortSignal): Promise<GlossaryViews> {
  if (!request.acronyms && !request.references) return {}
  const stop = AbortSignal.any([signal, AbortSignal.timeout(150)])
  let cancel: () => void
  const timeout = new Promise<never>((_, reject) => {
    cancel = () => reject(stop.reason)
    stop.addEventListener('abort', cancel, { once: true })
  })
  try {
    stop.throwIfAborted()
    const views = await Promise.race([timeout, ctx.serial('miorin/glossary/resolve', request, stop)])
    stop.throwIfAborted()
    if (views !== undefined) return views
    if (!request.acronyms) return {}
    publicView ??= { ...resolveDefaultAcronyms(), protectedRanges: () => [] }
    return { acronyms: publicView }
  } catch {
    return {}
  } finally {
    stop.removeEventListener('abort', cancel!)
  }
}

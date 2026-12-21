import type { Context } from '@deepseek-ai/cordis'
import { useChinese } from './polish.js'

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
  }
}

const limit = 512
const scopes = ['workspace', 'global'] as const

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
      ? `参考写法（matches 为[原词,候选]，vocabulary 为可能无关的词汇。逐处按语境判断，只输出整理后的口述原文）\n${JSON.stringify(data)}\n口述原文\n`
      : `Optional spellings (matches are [original, preferred], vocabulary may be unrelated). Judge in context. Output only the edited transcript.\n${JSON.stringify(data)}\nTranscript\n`
    if (Buffer.byteLength(prefix) > limit || /<\|(?:im_start|im_end|endoftext)\|>/.test(prefix)) return false
    prefixes.push(prefix)
    return true
  }
  for (const scope of scopes) {
    for (const { from, to, source } of matches) {
      if (source !== scope || typeof from !== 'string' || !from || typeof to !== 'string' || !to || from === to) continue
      if (from.length + to.length > limit || seen.has(from)) continue
      seen.add(from)
      pairs.push([from, to])
      if (append()) targets.add(to)
      else pairs.pop()
    }
  }
  for (const scope of scopes) {
    for (const { text: word, source } of refs.vocabulary) {
      if (source !== scope || typeof word !== 'string' || !word || word.length > limit || targets.has(word)) continue
      words.push(word)
      if (append()) targets.add(word)
      else words.pop()
    }
  }
  return prefixes
}

// Small models sometimes copy the reference block into the draft. Reject
// the completion rather than trying to remove part of the user's speech.
export function echoedReferences(output: string, original: string, prefix: string) {
  const [header, data, title] = prefix.split('\n')
  return [header, data, `${title}\n`].some(marker => output.includes(marker) && !original.includes(marker))
    || (/"(?:matches|vocabulary)"\s*:\s*\[/.test(output) && !/"(?:matches|vocabulary)"\s*:\s*\[/.test(original))
}

// Optional storage must leave time for the actual edit, even if a listener
// ignores cancellation. Never pass the transcript into a Cordis event.
export async function lookupPrefixes(ctx: Context, text: string, sessionId: string, signal: AbortSignal, workspaceId?: string) {
  const stop = AbortSignal.any([signal, AbortSignal.timeout(150)])
  let cancel: () => void
  const timeout = new Promise<undefined>(resolve => {
    cancel = () => resolve(undefined)
    stop.addEventListener('abort', cancel, { once: true })
  })
  try {
    stop.throwIfAborted()
    const refs = await Promise.race([timeout, ctx.serial('miorin/draft-glossary/personal-references', sessionId, stop, workspaceId)])
    return refs && !stop.aborted ? referencePrefixes(text, refs) : []
  } catch {
    return []
  } finally {
    stop.removeEventListener('abort', cancel!)
  }
}

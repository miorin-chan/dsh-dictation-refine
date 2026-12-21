import type { InputActions, InputState } from '@deepseek-ai/dsh-client-ui-conversation/client'
import { locateExact } from '@miorin/draft-match'
import { isPlan, type Plan } from './preferences.js'

interface Result {
  status: 'polished' | 'unchanged' | 'failed' | 'timeout' | 'cancelled' | 'stale'
  text: string
  items: { before: string; after: string }[]
  termCount: number
}
export interface Passage {
  plan: Plan
  original: string
  result?: Result
  showing: 'original' | 'refined'
  running?: AbortController
}
type Draft = Pick<InputState, 'draft' | 'draftRev' | 'phase' | 'occurrences'>
type Editor = Pick<InputActions, 'insertText' | 'captureInsertion'>
type Recognition = { ok: true; value: { text: string } } | { ok: false }
export type Transcribe = (request: unknown, signal: AbortSignal) => Promise<Recognition>

async function readPlan(signal: AbortSignal) {
  const response = await fetch(new URL('api/dictation-refine/plan', document.baseURI), {
    cache: 'no-store', signal: AbortSignal.any([signal, AbortSignal.timeout(2000)]),
  })
  const value = response.ok && await response.json()
  return isPlan(value) && value.preferences.mode !== 'raw' ? value : undefined
}

async function refine(sessionId: string, { plan, original }: Pick<Passage, 'plan' | 'original'>,
  trigger: 'manual' | 'auto', signal: AbortSignal, workspaceId?: string): Promise<Result> {
  const fallback = (status: Result['status']): Result => ({ text: original, status, items: [], termCount: 0 })
  const timeout = AbortSignal.timeout(plan.preferences.timeoutMs + 500)
  const stop = AbortSignal.any([signal, timeout])
  try {
    stop.throwIfAborted()
    const response = await fetch(new URL('api/dictation-refine/polish', document.baseURI), {
      method: 'POST', cache: 'no-store', headers: { 'Content-Type': 'application/json' }, signal: stop,
      body: JSON.stringify({ revision: plan.revision, text: original, trigger, sessionId, workspaceId }),
    })
    if (response.status === 409) return fallback('stale')
    const data = response.ok && await response.json()
    stop.throwIfAborted()
    if (data?.status === 'timeout' || data?.status === 'cancelled') return fallback(data.status)
    if ((data?.status !== 'polished' && data?.status !== 'unchanged') || typeof data.text !== 'string' || !data.text.trim()) {
      return fallback('failed')
    }
    return { text: data.text, status: data.text === original ? 'unchanged' : 'polished',
      termCount: Number.isSafeInteger(data.termCount) ? data.termCount : 0,
      items: Array.isArray(data.items) ? data.items.filter((pair: Result['items'][number]) =>
        typeof pair?.before === 'string' && typeof pair.after === 'string') : [] }
  } catch { return fallback(signal.aborted ? 'cancelled' : timeout.aborted ? 'timeout' : 'failed') }
}

// Structural VoiceRefinement adapter for editors using @miorin/dsh-voice-dictation.
// Each editor owns insertion and version history. Never silently upgrade an old plan.
export async function forEditor(sessionId: string, signal: AbortSignal, appleLabel: string, workspaceId?: string) {
  const plan = await readPlan(signal).catch(() => undefined)
  if (!plan || signal.aborted) return
  const { target, provider, model, mode } = plan.preferences
  return {
    model: target === 'apple' ? appleLabel : target === 'local' ? model : `${provider} / ${model}`,
    revision: plan.revision,
    automatic: mode === 'auto',
    async refine(original: string, stop: AbortSignal, trigger: 'manual' | 'auto') {
      const result = await refine(sessionId, { original, plan }, trigger, AbortSignal.any([signal, stop]), workspaceId)
      if (result.status !== 'polished' && result.status !== 'unchanged') throw new Error(result.status)
      return { text: result.text, items: result.items }
    },
  }
}

// The native recorder owns its selection, insertion and conflict UI. Only observe the
// resulting draft after it collapses. Never reinterpret expanded chip text as editor offsets.
export function createPassage(sessionId: string, actions: Editor, native: Transcribe) {
  let current: Passage | undefined
  let waiting: number | undefined
  let position: { start: number; end: number } | undefined
  let draft: Draft | undefined
  let generation = 0
  const listeners = new Set<() => void>()
  function publish(value?: Passage) {
    current = value
    for (const notify of listeners) notify()
  }
  function clear() {
    generation++
    waiting = undefined
    position = undefined
    draft = undefined
    current?.running?.abort()
    if (current) publish()
  }
  function range(value: Passage) {
    if (!draft || draft.phase !== 'plain' || draft.occurrences.length || waiting !== undefined) return
    const text = value.showing === 'original' ? value.original : value.result!.text
    const match = locateExact(draft.draft, text)
    if (match.kind !== 'unique') return
    // Quotes project to Markdown but occupy one unit in a TokenSpan. InputState
    // omits their offsets, so decline edits after a possible quote or command.
    if (draft.draft.startsWith('/') || draft.draft.slice(0, match.end).includes('> ')) return
    return { start: match.start, end: match.end, draftRev: draft.draftRev }
  }
  function sync(state: Draft, expanded: boolean) {
    const previous = draft
    draft = state
    if (!current || expanded) return
    const first = waiting !== undefined
    if (first && state.draftRev === waiting) return clear()
    waiting = undefined
    const span = range(current)
    if (!span) return clear()
    if (!first && previous && position && previous.draftRev !== state.draftRev) {
      const samePrefix = previous.draft.slice(0, position.start) === state.draft.slice(0, span.start)
      const sameSuffix = previous.draft.slice(position.end) === state.draft.slice(span.end)
      if (span.end - span.start < 4 || (!samePrefix && !sameSuffix)) return clear()
    }
    position = span
  }
  async function transcribe(request: unknown, signal: AbortSignal) {
    clear()
    const run = generation
    const settings = readPlan(signal).catch(() => undefined)
    const transcript = await native(request, signal)
    if (!transcript.ok || !transcript.value.text.trim() || signal.aborted) return transcript
    const plan = await settings
    if (!plan || run !== generation || signal.aborted) return transcript
    const original = transcript.value.text
    const passage: Passage = { plan, original, showing: 'original' }
    if (plan.preferences.mode === 'auto') {
      const running = new AbortController()
      publish({ ...passage, running })
      const result = await refine(sessionId, passage, 'auto', AbortSignal.any([signal, running.signal]))
      if (run !== generation) return transcript
      if (signal.aborted) { clear(); return transcript }
      passage.result = result
      if (result.status === 'polished') passage.showing = 'refined'
    }
    try { waiting = actions.captureInsertion().draftRev }
    catch { clear(); return transcript }
    publish(passage)
    return passage.showing === 'refined' ? { ...transcript, value: { ...transcript.value, text: passage.result!.text } } : transcript
  }
  async function apply(entry: Passage) {
    if (entry !== current) return
    if (entry.running) return entry.running.abort()
    if (!range(entry)) return clear()
    let result = entry.result
    if (result?.status !== 'polished') {
      if (result?.status === 'unchanged' || result?.status === 'stale') return
      const running = new AbortController()
      const pending = { ...entry, running }
      publish(pending)
      result = await refine(sessionId, pending, 'manual', running.signal)
      if (current !== pending) return
      if (result.status !== 'polished') return publish({ ...entry, result })
    }
    const span = range(entry)
    const showing = entry.showing === 'original' ? 'refined' : 'original'
    const text = showing === 'original' ? entry.original : result.text
    if (!span || !actions.insertText(text, span)) return clear()
    waiting = span.draftRev
    publish({ ...entry, showing, result })
  }
  return { transcribe, apply, sync, clear, read: () => current,
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener) } } }
}

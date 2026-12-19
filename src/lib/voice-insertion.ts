import type { InputActions } from '@deepseek-ai/dsh-client-ui-conversation/client'
import { qwenProvider } from './preferences.js'

export interface Difference { before: string; after: string }
interface Insertion { revision: number; start: number; end: number }
interface Retry extends Insertion { text: string; ticket: string; running?: AbortController; failed?: boolean }
interface Versions extends Insertion {
  original: string
  refined: string
  showing: 'original' | 'refined'
  warning: boolean
}
// Earlier engines can supply advisory snippets without the original needed for undo.
export type Notice = { revision: number; items: Difference[] } | Retry | Versions
type Transcribe = (request: unknown, signal: AbortSignal) => Promise<unknown>
type RetryRequest = (text: string, ticket: string, signal: AbortSignal) => Promise<Response>

// VoiceInput pins the explicit provider and language when recording starts. Never
// infer a recording from draft edits, or repeat a possibly billable transcription.
export function withManualRefinement(native: Transcribe): Transcribe {
  return async (request, signal) => {
    if (!request || typeof request !== 'object' || !('providerId' in request) || typeof request.providerId !== 'string'
      || !request.providerId || request.providerId === qwenProvider || request.providerId === 'auto'
      || !('audioBase64' in request) || typeof request.audioBase64 !== 'string') return native(request, signal)
    const { providerId, audioBase64 } = request
    const language = 'language' in request ? request.language : undefined
    const response = await fetch(new URL('api/dictation-refine/transcribe', document.baseURI), {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, signal, cache: 'no-store',
      body: JSON.stringify({ providerId, audioBase64, language }),
    })
    signal.throwIfAborted()
    // Missing route, unavailable controller or non-owner. No recognizer has run.
    if ([204, 403, 404].includes(response.status)) return native(request, signal)
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    return response.json()
  }
}

const requestRetry: RetryRequest = (text, ticket, signal) => fetch(new URL('api/dictation-refine/retry', document.baseURI), {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text, ticket }),
  cache: 'no-store', signal: AbortSignal.any([signal, AbortSignal.timeout(20000)]),
})

// Keep detect coordinates, not clipboard offsets. The editor places its caret after inserted text.
function insertedRange(actions: InputActions, start: number, text: string) {
  const { draftRev: revision, start: caret, end } = actions.captureInsertion()
  if (caret === end && end === start + text.length) return { start, end, revision }
}

function versions(range: Insertion, original: string, refined: string, items: Difference[]): Versions {
  return { ...range, original, refined, showing: 'refined', warning: items.length > 0 }
}

// An input facade belongs to one retained session. Never put speech in a global last-result endpoint.
export function noticeStore(request: RetryRequest = requestRetry) {
  const notices = new WeakMap<InputActions, Notice>()
  const listeners = new Set<() => void>()
  function publish(actions: InputActions, notice?: Notice) {
    const previous = notices.get(actions)
    if (previous && 'ticket' in previous) previous.running?.abort()
    if (notice) notices.set(actions, notice)
    else if (!notices.delete(actions)) return
    for (const listener of listeners) listener()
  }
  function toggle(actions: InputActions, notice: Versions) {
    if (notices.get(actions) !== notice) return
    const { revision, start, end } = notice
    const showing = notice.showing === 'refined' ? 'original' : 'refined'
    const text = notice[showing]
    if (actions.captureInsertion().draftRev !== revision || !actions.insertText(text, { start, end, draftRev: revision })) {
      return publish(actions)
    }
    const range = insertedRange(actions, start, text)
    publish(actions, range && { ...notice, ...range, showing })
  }
  async function retry(actions: InputActions, notice: Retry) {
    if (notice.running || notices.get(actions) !== notice) return
    const { revision, start, end, text, ticket } = notice
    if (actions.captureInsertion().draftRev !== revision) return publish(actions)
    const running = new AbortController()
    const pending = { ...notice, running }
    publish(actions, pending)
    try {
      const response = await request(text, ticket, running.signal)
      if (running.signal.aborted) return
      if (response.status === 409) return publish(actions)
      if (!response.ok) throw new Error('Retry failed')
      const value = await response.json()
      if (running.signal.aborted) return
      if (typeof value?.text !== 'string' || !value.text.trim()) throw new Error('No text')
      // A successful no-op is final. Do not rewrite the selection or create an extra undo step.
      if (value.text === text || actions.captureInsertion().draftRev !== revision
        || !actions.insertText(value.text, { start, end, draftRev: revision })) return publish(actions)
      const range = insertedRange(actions, start, value.text)
      publish(actions, range && versions(range, text, value.text, differences(value.dictationAdvisories)))
    } catch {
      if (notices.get(actions) === pending) {
        publish(actions, actions.captureInsertion().draftRev === revision ? { ...notice, failed: true } : undefined)
      }
    }
  }
  return {
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener) } },
    read: (actions: InputActions) => notices.get(actions),
    publish, retry, toggle,
  }
}

function differences(value: unknown) {
  const items: Difference[] = []
  if (!Array.isArray(value)) return items
  for (const pair of value.slice(0, 3)) {
    if (typeof pair?.before === 'string' && typeof pair.after === 'string' && pair.before !== pair.after
      && pair.before.length <= 80 && pair.after.length <= 80) items.push({ before: pair.before, after: pair.after })
  }
  return items
}

function resultWithHints(result: unknown) {
  if (!result || typeof result !== 'object' || !('ok' in result) || result.ok !== true || !('value' in result)) return
  const value = result.value
  if (!value || typeof value !== 'object' || !('text' in value) || typeof value.text !== 'string' || !value.text.trim()) return
  if ('dictationRetry' in value && typeof value.dictationRetry === 'string' && /^[a-f0-9]{64}$/.test(value.dictationRetry)) {
    return { text: value.text, ticket: value.dictationRetry }
  }
  const items = differences('dictationAdvisories' in value && value.dictationAdvisories)
  if ('dictationOriginal' in value && typeof value.dictationOriginal === 'string' && value.dictationOriginal.trim()) {
    if (value.text === value.dictationOriginal) return
    return { text: value.text, original: value.dictationOriginal, items }
  }
  if (items.length) return { text: value.text, items }
}

// One instance per native recorder. It may offer to insert the same pending result again after a conflict.
export function recordingActions(actions: InputActions, transcribe: Transcribe, store: ReturnType<typeof noticeStore>) {
  let current: AbortSignal | undefined
  let pending: ReturnType<typeof resultWithHints>
  return {
    async transcribe(request: unknown, signal: AbortSignal) {
      current = signal
      pending = undefined
      const result = await transcribe(request, signal)
      if (current === signal && !signal.aborted) {
        try { pending = resultWithHints(result) } catch { /* Ignore malformed optional metadata. */ }
      }
      return result
    },
    inputActions: {
      ...actions,
      insertText(text, span) {
        if (!actions.insertText(text, span)) return false
        const match = pending
        pending = undefined
        try {
          if (!match || current?.aborted || text !== match.text) store.publish(actions)
          else {
            const range = insertedRange(actions, span.start, text)
            if (range && match.original) store.publish(actions, versions(range, match.original, text, match.items))
            else if (range && match.ticket) store.publish(actions, { ...range, text, ticket: match.ticket })
            else if (match.items?.length) store.publish(actions, { revision: actions.captureInsertion().draftRev, items: match.items })
            else store.publish(actions)
          }
        } catch { /* The editor has already committed the insertion. Never offer a duplicate retry. */ }
        return true
      },
    } satisfies InputActions,
  }
}

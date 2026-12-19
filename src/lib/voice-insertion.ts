import type { InputActions } from '@deepseek-ai/dsh-client-ui-conversation/client'

export interface Difference { before: string; after: string }
export interface Notice { revision: number; items: Difference[] }
type Transcribe = (request: unknown, signal: AbortSignal) => Promise<unknown>

// An input facade belongs to one retained session. Never put speech in a global last-result endpoint.
export function noticeStore() {
  const notices = new WeakMap<InputActions, Notice>()
  const listeners = new Set<() => void>()
  function publish(actions: InputActions, notice?: Notice) {
    if (notice) notices.set(actions, notice)
    else if (!notices.delete(actions)) return
    for (const listener of listeners) listener()
  }
  return {
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener) } },
    read: (actions: InputActions) => notices.get(actions),
    publish,
  }
}

function resultWithHints(result: unknown) {
  if (!result || typeof result !== 'object' || !('ok' in result) || result.ok !== true || !('value' in result)) return
  const value = result.value
  if (!value || typeof value !== 'object' || !('text' in value) || typeof value.text !== 'string'
    || !('dictationAdvisories' in value) || !Array.isArray(value.dictationAdvisories)) return
  const items: Difference[] = []
  for (const pair of value.dictationAdvisories.slice(0, 3)) {
    if (typeof pair?.before === 'string' && typeof pair.after === 'string' && pair.before !== pair.after
      && pair.before.length <= 80 && pair.after.length <= 80) items.push({ before: pair.before, after: pair.after })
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
          if (match && !current?.aborted && text === match.text) {
            store.publish(actions, { revision: actions.captureInsertion().draftRev, items: match.items })
          } else store.publish(actions)
        } catch { /* The editor has already committed the insertion. Never offer a duplicate retry. */ }
        return true
      },
    } satisfies InputActions,
  }
}

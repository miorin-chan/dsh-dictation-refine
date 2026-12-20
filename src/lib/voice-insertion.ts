import type { InputActions } from '@deepseek-ai/dsh-client-ui-conversation/client'
import { createRefinementStore, trackTranscription, type RetryRequest } from '@miorin/dsh-voice-dictation'
import { finishPassage, type ReviewContext } from './local-review.js'

type Transcribe = (request: unknown, signal: AbortSignal) => Promise<unknown>

// The native review decision belongs to both versions of this passage. Toggling
// copies the notice, so it survives redo but never transfers to the next insertion.
export function reviewed(notice: object) {
  return 'reviewed' in notice && notice.reviewed === true
}

// Keep detect coordinates, not clipboard offsets. The editor places its caret after inserted text.
function insertedRange(actions: InputActions, start: number, text: string) {
  const { draftRev: revision, start: caret, end } = actions.captureInsertion()
  if (caret === end && end === start + text.length) return { start, end, revision }
}

export function noticeStore(request?: RetryRequest, retainText = false, check?: Parameters<typeof finishPassage>[5]) {
  const contexts = new WeakMap<InputActions, ReviewContext>()
  async function finalize(actions: InputActions, original: string, result: string, signal: AbortSignal) {
    const context = contexts.get(actions)
    return context ? finishPassage(original, result, context, signal, () => contexts.get(actions) === context, check) : result
  }
  const store = createRefinementStore<InputActions, number>({
    retainText, finalize,
    revision: actions => actions.captureInsertion().draftRev,
    replace(actions, { start, end, revision }, text) {
      if (actions.insertText(text, { start, end, draftRev: revision })) return insertedRange(actions, start, text)
    },
  }, request)
  return { ...store, retainText, finalize,
    bind(actions: InputActions, context: ReviewContext) {
      contexts.set(actions, context)
      return () => { if (contexts.get(actions) === context) contexts.delete(actions) }
    },
    keep(actions: InputActions, notice: ReturnType<typeof store.read>) {
      if (!notice || !('showing' in notice) || notice.showing !== 'refined' || store.read(actions) !== notice
        || actions.captureInsertion().draftRev !== notice.revision) return
      const done = { ...notice, reviewed: true }
      store.publish(actions, done)
    },
    apply(actions: InputActions, notice: ReturnType<typeof store.read>, text: string) {
      if (!notice || !('showing' in notice) || notice.showing !== 'refined' || store.read(actions) !== notice
        || !text.trim() || notice.refined === text || actions.captureInsertion().draftRev !== notice.revision) return false
      const { start, end, revision } = notice
      if (!actions.insertText(text, { start, end, draftRev: revision })) return false
      const range = insertedRange(actions, start, text)
      const done = range && { ...notice, ...range, refined: text, reviewed: true }
      store.publish(actions, done)
      return true
    },
  }
}

// One instance per native recorder. It may offer to insert the same pending result again after a conflict.
export function recordingActions(actions: InputActions, transcribe: Transcribe, store: ReturnType<typeof noticeStore>) {
  const pending = trackTranscription({ retainText: store.retainText })
  return {
    transcribe(request: unknown, signal: AbortSignal) {
      return pending.transcribe(request, signal, async () => {
        const result = await transcribe(request, signal)
        try {
          if (!result || typeof result !== 'object' || !('ok' in result) || result.ok !== true || !('value' in result)) return result
          const data = result.value
          if (!data || typeof data !== 'object' || !('text' in data) || typeof data.text !== 'string' || !data.text.trim()
            || 'dictationRetry' in data || signal.aborted) return result
          const original = 'dictationOriginal' in data && typeof data.dictationOriginal === 'string' && data.dictationOriginal.trim()
            ? data.dictationOriginal : 'dictationProcessed' in data && data.dictationProcessed === true ? data.text : undefined
          if (!original) return result
          const text = await store.finalize(actions, original, data.text, signal)
          if (text !== data.text && !signal.aborted) return { ...result, value: { ...data, text, dictationOriginal: original } }
        } catch { /* Optional metadata must never prevent insertion. */ }
        return result
      })
    },
    inputActions: {
      ...actions,
      insertText(text, span) {
        if (!actions.insertText(text, span)) return false
        const match = pending.take(text)
        try {
          if (!match || text !== match.text) store.publish(actions)
          else store.accept(actions, insertedRange(actions, span.start, text), match)
        } catch { /* The editor has already committed the insertion. Never offer a duplicate retry. */ }
        return true
      },
    } satisfies InputActions,
  }
}

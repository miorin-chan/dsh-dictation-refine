import type { InputActions } from '@deepseek-ai/dsh-client-ui-conversation/client'
import { createRefinementStore, trackTranscription, type RetryRequest } from '@miorin/dsh-voice-dictation'

type Transcribe = (request: unknown, signal: AbortSignal) => Promise<unknown>

// Keep detect coordinates, not clipboard offsets. The editor places its caret after inserted text.
function insertedRange(actions: InputActions, start: number, text: string) {
  const { draftRev: revision, start: caret, end } = actions.captureInsertion()
  if (caret === end && end === start + text.length) return { start, end, revision }
}

export function noticeStore(request?: RetryRequest) {
  return createRefinementStore<InputActions, number>({
    revision: actions => actions.captureInsertion().draftRev,
    replace(actions, { start, end, revision }, text) {
      if (actions.insertText(text, { start, end, draftRev: revision })) return insertedRange(actions, start, text)
    },
  }, request)
}

// One instance per native recorder. It may offer to insert the same pending result again after a conflict.
export function recordingActions(actions: InputActions, transcribe: Transcribe, store: ReturnType<typeof noticeStore>) {
  const pending = trackTranscription()
  return {
    transcribe(request: unknown, signal: AbortSignal) {
      return pending.transcribe(request, signal, () => transcribe(request, signal))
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

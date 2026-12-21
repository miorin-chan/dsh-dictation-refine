import type { InputActions, InputState } from '@deepseek-ai/dsh-client-ui-conversation/client'
import {
  createPassageRefinement, preparePassage,
  type DictationAction, type DraftSnapshot, type PlanScope, type TextRange, type RefinementOutcome, type VoiceRefinement,
} from '@miorin/dsh-voice-dictation/refinement'
import { isPlan, modelName, type Plan } from './preferences.js'

export type NativeDraft = Pick<InputState, 'draft' | 'draftRev' | 'phase' | 'occurrences'>
type NativeEditor = Pick<InputActions, 'insertText' | 'captureInsertion'>
type Recognition = { ok: true; value: { text: string } } | { ok: false }
export type Transcribe = (request: unknown, signal: AbortSignal) => Promise<Recognition>

export interface NativePassageView {
  readonly polishing?: { readonly model: string; abort(): void }
  readonly action?: DictationAction
}

export const ATOM = '\ufffc'

/**
 * Project DSH's clipboard-text draft into detect/TokenSpan coordinates using
 * only `InputState.occurrences`: each validated reference chip occupies one
 * U+FFFC atom. Leading commands and non-plain submit phases decline editing.
 */
export function projectNativeDraft(state: NativeDraft): DraftSnapshot | undefined {
  if (state.phase !== 'plain' || state.draft.startsWith('/')) return
  if (!state.occurrences.length) return { text: state.draft, revision: state.draftRev }
  let text = '', cursor = 0
  for (const occ of state.occurrences) {
    if (occ.offset < cursor || occ.length <= 0 || occ.offset + occ.length > state.draft.length) return
    if (state.draft.slice(occ.offset, occ.offset + occ.length) !== occ.clipboardText) return
    text += state.draft.slice(cursor, occ.offset) + ATOM
    cursor = occ.offset + occ.length
  }
  return { text: text + state.draft.slice(cursor), revision: state.draftRev }
}

/** Replace only the characters that differ, keeping the caret and native undo close to the change. */
function narrowEdit(before: string, after: string, offset: number) {
  const limit = Math.min(before.length, after.length)
  let head = 0
  while (head < limit && before[head] === after[head]) head++
  if (/[\uD800-\uDBFF]/.test(before[head - 1] ?? '')) head--
  let tail = 0
  while (tail < limit - head && before.at(-1 - tail) === after.at(-1 - tail)) tail++
  if (/[\uDC00-\uDFFF]/.test(before.at(-tail || before.length) ?? '')) tail--
  return { text: after.slice(head, after.length - tail), start: offset + head, end: offset + before.length - tail }
}

async function readPlan(signal: AbortSignal) {
  const response = await fetch(new URL('api/dictation-refine/plan', document.baseURI), {
    cache: 'no-store', signal: AbortSignal.any([signal, AbortSignal.timeout(2000)]),
  })
  const value = response.ok && await response.json()
  return isPlan(value) && value.preferences.mode !== 'raw' ? value : undefined
}

async function requestPolish(
  sessionId: string,
  plan: Plan,
  original: string,
  trigger: 'manual' | 'auto',
  signal: AbortSignal,
  workspaceId?: string,
): Promise<RefinementOutcome> {
  const timeout = AbortSignal.timeout(plan.preferences.timeoutMs + 500)
  const stop = AbortSignal.any([signal, timeout])
  try {
    stop.throwIfAborted()
    const response = await fetch(new URL('api/dictation-refine/polish', document.baseURI), {
      method: 'POST', cache: 'no-store', headers: { 'Content-Type': 'application/json' }, signal: stop,
      body: JSON.stringify({ revision: plan.revision, text: original, trigger, sessionId, workspaceId }),
    })
    if (response.status === 409) return { status: 'stale' }
    const data = response.ok && await response.json()
    stop.throwIfAborted()
    if (data?.status === 'timeout' || data?.status === 'cancelled') return { status: data.status }
    if ((data?.status !== 'polished' && data?.status !== 'unchanged') || typeof data.text !== 'string' || !data.text.trim()) {
      return { status: 'failed' }
    }
    const termCount = Number.isSafeInteger(data.termCount) ? data.termCount : 0
    if (data.text === original) return { status: 'unchanged', termCount }
    const items = Array.isArray(data.items)
      ? data.items.filter((pair: { before?: unknown; after?: unknown }) =>
          typeof pair?.before === 'string' && typeof pair.after === 'string') : []
    return { status: 'polished', text: data.text, items, termCount }
  } catch {
    return { status: signal.aborted ? 'cancelled' : timeout.aborted ? 'timeout' : 'failed' }
  }
}

function createPlanProvider(
  sessionId: string,
  plan: Plan,
  appleLabel: string,
  lifetimeSignal: AbortSignal,
  workspaceId?: string,
): VoiceRefinement {
  return {
    model: modelName(plan.preferences, appleLabel),
    revision: plan.revision,
    automatic: plan.preferences.mode === 'auto',
    termsEnabled: plan.preferences.terms,
    refine(original, stop, trigger) {
      return requestPolish(sessionId, plan, original, trigger, AbortSignal.any([lifetimeSignal, stop]), workspaceId)
    },
  }
}

/** Shared VoiceRefinement provider used by both native composer and `miorin/dictation-refine/plan` consumers. */
export async function forEditor(
  sessionId: string,
  signal: AbortSignal,
  appleLabel: string,
  workspaceId?: string,
): Promise<VoiceRefinement | undefined> {
  const plan = await readPlan(signal).catch(() => undefined)
  if (!plan || signal.aborted) return
  return createPlanProvider(sessionId, plan, appleLabel, signal, workspaceId)
}

/** Thin native-composer bridge over the shared passage refinement state machine. */
export function createPassage(
  sessionId: string,
  actions: NativeEditor,
  native: Transcribe,
  appleLabel: string | (() => string) = 'Apple',
  getWorkspaceId?: () => string | undefined,
) {
  let latestDraft: NativeDraft | undefined
  let isLocked = false
  let mayQuote = true
  let generation = 0
  let inflight: AbortController | undefined
  let view: NativePassageView = {}
  const listeners = new Set<() => void>()

  function notify(next: NativePassageView) {
    view = next
    for (const listener of listeners) listener()
  }

  const readDraft = () => (latestDraft ? projectNativeDraft(latestDraft) : undefined)
  const refinement = createPassageRefinement(
    () => ({
      readDraft,
      isLocked: () => isLocked,
      // InputState omits quote offsets; decline edits that follow a possible block quote.
      // Reference chips have no text to refine and must survive a replacement.
      acceptRange: (draft, range) => !(mayQuote && draft.text.slice(0, range.end).includes('> '))
        && !draft.text.slice(range.start, range.end).includes(ATOM),
      replace(text, range) {
        const draft = readDraft()
        if (range.revision === undefined || draft?.revision !== range.revision) return { kind: 'failed' }
        const edit = narrowEdit(draft.text.slice(range.start, range.end), text, range.start)
        const ok = actions.insertText(edit.text, { start: edit.start, end: edit.end, draftRev: range.revision })
        return ok ? { kind: 'pending', pending: { fragment: text, afterRevision: range.revision } } : { kind: 'failed' }
      },
    }),
    action => { if (action || view.action) notify(action ? { action } : {}) },
  )

  const readLabel = () => typeof appleLabel === 'function' ? appleLabel() : appleLabel

  function clear() {
    generation++
    latestDraft = undefined
    inflight?.abort()
    inflight = undefined
    refinement.clear()
    if (view.polishing || view.action) notify({})
  }

  /** `quotes` tells whether the editor shows a block quote, which InputState cannot. */
  function sync(state: NativeDraft, expanded: boolean, locked = false, quotes = true) {
    latestDraft = state
    isLocked = locked
    mayQuote = quotes
    if (!expanded) refinement.sync()
  }

  /** Offer to refine the selected text. The local plan is read here; the text leaves only on `apply`. */
  function select(span?: TextRange & { readonly draftRev: number }) {
    const usable = span && !inflight && span.end > span.start && span.draftRev === latestDraft?.draftRev
    refinement.select(usable ? span : undefined, () => {
      const controller = new AbortController()
      const run = generation
      const scope: PlanScope = { signal: controller.signal, abort: () => controller.abort(), current: () => run === generation }
      return { scope, plan: forEditor(sessionId, controller.signal, readLabel(), getWorkspaceId?.()) }
    })
  }

  async function transcribe(request: unknown, signal: AbortSignal) {
    clear()
    const run = generation
    const workspaceId = getWorkspaceId?.()
    const label = readLabel()
    const planAbort = inflight = new AbortController()
    const settings = readPlan(AbortSignal.any([signal, planAbort.signal])).catch(() => undefined)
    const transcript = await native(request, signal)
    if (!transcript.ok || !transcript.value.text.trim() || signal.aborted) {
      planAbort.abort()
      return transcript
    }
    const plan = await settings
    if (!plan || run !== generation || signal.aborted) {
      planAbort.abort()
      return transcript
    }
    const original = transcript.value.text
    const provider = createPlanProvider(sessionId, plan, label, planAbort.signal, workspaceId)
    const scope: PlanScope = { signal: planAbort.signal, abort: () => planAbort.abort(), current: () => run === generation }
    const { prepared, text: deliveryText } = await preparePassage(
      provider, original, AbortSignal.any([signal, planAbort.signal]),
      abort => notify({ polishing: { model: provider.model, abort } }), scope,
    )
    if (run !== generation) { planAbort.abort(); return transcript }
    if (signal.aborted) { clear(); return transcript }
    let afterRevision: number
    try { afterRevision = actions.captureInsertion().draftRev }
    catch { clear(); return transcript }
    inflight = undefined
    refinement.attach(prepared, { pending: { fragment: deliveryText, afterRevision } })
    return deliveryText !== original ? { ...transcript, value: { ...transcript.value, text: deliveryText } } : transcript
  }

  return {
    transcribe, apply: refinement.apply, toggleEdit: refinement.toggle, locate: refinement.locate,
    select, sync, clear, read: () => view,
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener) } },
  }
}

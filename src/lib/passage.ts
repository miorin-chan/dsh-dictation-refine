import type { InputActions, InputState } from '@deepseek-ai/dsh-client-ui-conversation/client'
import { fetchBridge } from '@miorin/dsh-http-bridge/client'
import {
  DEFAULT_VOICE_POST_PROCESS,
  continuationJoinPrefix,
  isOmittablePeriod,
  postProcessTranscript,
  resolveOmittedTailPeriod,
  type GlossaryDraftMatch,
  type VoicePostProcessOptions,
} from '@miorin/dsh-voice-dictation'
import {
  createPassageRefinement, preparePassage, projectComposerDraft,
  type DictationAction, type DraftSnapshot, type PlanScope, type ProjectedComposerDraft, type TextRange, type RefinementOutcome, type VoiceRefinement,
} from '@miorin/dsh-voice-dictation/refinement'
import { displayNames, isPlan, type Plan } from './preferences.js'
import { activeLocalModels, activeModels, CORRECTIONS_ID, createDictationRegistry, type PipelineLabel, type PipelineTrace } from './pipeline.js'

export type NativeDraft = Pick<InputState, 'draft' | 'draftRev' | 'phase' | 'occurrences'>
type NativeEditor = Pick<InputActions, 'insertText' | 'captureInsertion'>
type Recognition = { ok: true; value: { text: string } } | { ok: false }
export type Transcribe = (request: unknown, signal: AbortSignal) => Promise<Recognition>
type Translate = (key: 'apple' | PipelineLabel | 'skippedAcronyms' | 'dictationCorrections' | 'correctionsTimeout' | 'correctionsFailed') => string

export interface NativePassageView {
  readonly polishing?: { readonly model: string; abort(): void }
  readonly action?: DictationAction
  readonly settingsNotice?: { readonly id: number; dismiss(): void }
  readonly glossaryNotice?: { readonly id: number; readonly text: string; dismiss(): void }
}

const ATOM = '\ufffc'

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

async function fetchSettings(signal: AbortSignal): Promise<Plan | undefined> {
  const response = await fetchBridge(new URL('api/dictation-refine/plan', document.baseURI), { signal })
  const value = response.ok && await response.json()
  return isPlan(value) ? value : undefined
}

// Bound the wait even if the transport or response body ignores cancellation.
function readSettings(signal: AbortSignal): Promise<Plan | undefined> {
  const stop = AbortSignal.any([signal, AbortSignal.timeout(2000)])
  return new Promise(resolve => {
    const skip = () => resolve(undefined)
    if (stop.aborted) return skip()
    stop.addEventListener('abort', skip, { once: true })
    void fetchSettings(stop).then(resolve, skip).finally(() => stop.removeEventListener('abort', skip))
  })
}

async function readPlan(signal: AbortSignal) {
  const value = await readSettings(signal)
  return value && value.preferences.mode !== 'raw' ? value : undefined
}

/** Always-on voice post-processing settings for `connectVoice` editors, even in raw mode. */
export async function postProcessForEditor(signal: AbortSignal): Promise<VoicePostProcessOptions | undefined> {
  const value = await readSettings(signal)
  if (!value || signal.aborted) return
  return {
    smartOmitPeriod: value.preferences.smartOmitPeriod,
    sentenceSeparator: value.preferences.sentenceSeparator,
  }
}

async function requestPolish(
  sessionId: string,
  plan: Plan,
  original: string,
  trigger: 'manual' | 'auto',
  signal: AbortSignal,
  t: Translate,
  workspaceId?: string,
  selection?: boolean,
): Promise<RefinementOutcome> {
  const timeout = AbortSignal.timeout(plan.preferences.timeoutMs + 500)
  const stop = AbortSignal.any([signal, timeout])
  try {
    stop.throwIfAborted()
    const response = await fetchBridge(new URL('api/dictation-refine/polish', document.baseURI), {
      method: 'POST', signal: stop,
      json: {
        revision: plan.revision, text: original, trigger, sessionId, workspaceId,
        ...(selection ? { selection: true } : {}),
      },
    })
    if (response.status === 409) return { status: 'stale' }
    const data = response.ok && await response.json()
    stop.throwIfAborted()
    if (data?.status === 'timeout' || data?.status === 'cancelled') return { status: data.status }
    if ((data?.status !== 'polished' && data?.status !== 'unchanged') || typeof data.text !== 'string' || !data.text.trim()) {
      return { status: 'failed' }
    }
    const termCount = Number.isSafeInteger(data.termCount) && data.termCount >= 0 ? data.termCount : 0
    const exampleCount = Number.isSafeInteger(data.exampleCount) && data.exampleCount >= 0 ? data.exampleCount : 0
    const notice = data.modelFallback === 'timeout' ? { notice: t('correctionsTimeout') }
      : data.modelFallback === 'failed' ? { notice: t('correctionsFailed') }
      : data.skippedAcronyms ? { notice: t('skippedAcronyms') } : {}
    if (data.text === original) return { status: 'unchanged', termCount, exampleCount, ...notice }
    const items = Array.isArray(data.items)
      ? data.items.filter((pair: { before?: unknown; after?: unknown }) =>
          typeof pair?.before === 'string' && typeof pair.after === 'string') : []
    // The shared review resolves titles by morphism id. Give repeated steps a distinct lookup key
    // in its view of the trace, keeping the saved plan and the Host's execution trace unchanged.
    let trace: PipelineTrace | undefined = Array.isArray(data.trace?.steps) ? data.trace : undefined
    if (trace) {
      const seen = new Set<string>()
      const repeated = new Set<string>()
      for (const node of plan.preferences.pipeline.nodes) {
        if (!node.enabled) continue
        if (seen.has(node.morphismId)) repeated.add(node.morphismId)
        seen.add(node.morphismId)
      }
      if (repeated.size) trace = { ...trace, steps: trace.steps.map(step => repeated.has(step?.morphismId)
        ? { ...step, morphismId: `step:${step.nodeId}` } : step) }
    }
    return { status: 'polished', text: data.text, items, termCount, exampleCount, ...notice, ...(trace ? { trace } : {}) }
  } catch {
    return { status: signal.aborted ? 'cancelled' : timeout.aborted ? 'timeout' : 'failed' }
  }
}

function createPlanProvider(
  sessionId: string,
  plan: Plan,
  t: Translate,
  lifetimeSignal: AbortSignal,
  workspaceId?: string,
): VoiceRefinement {
  const names = displayNames(plan.preferences, createDictationRegistry(undefined, t), t('apple'))
  return {
    model: names.model || t('dictationCorrections'),
    stepTitle: id => id === CORRECTIONS_ID ? t('dictationCorrections') : names.stepTitle(id),
    revision: plan.revision,
    automatic: plan.preferences.mode === 'auto',
    termsEnabled: activeModels(plan.preferences).some(node => node.config.terms),
    refine(original, stop, trigger, selection) {
      return requestPolish(sessionId, plan, original, trigger, AbortSignal.any([lifetimeSignal, stop]), t, workspaceId, selection)
    },
  }
}

/** Shared VoiceRefinement provider used by both native composer and `miorin/dictation-refine/plan` consumers. */
export async function forEditor(
  sessionId: string,
  signal: AbortSignal,
  t: Translate,
  workspaceId?: string,
  onAutoLocal?: () => void,
): Promise<VoiceRefinement | undefined> {
  const plan = await readPlan(signal)
  if (!plan || signal.aborted) return
  if (onAutoLocal && plan.preferences.mode === 'auto' && activeLocalModels(plan.preferences).length) {
    onAutoLocal()
  }
  return createPlanProvider(sessionId, plan, t, signal, workspaceId)
}

/** Thin native-composer bridge over the shared passage refinement state machine. */
export function createPassage(
  sessionId: string,
  actions: NativeEditor,
  native: Transcribe,
  t: Translate,
  getWorkspaceId?: () => string | undefined,
  options?: { getEditor?: () => HTMLElement | null | undefined },
) {
  let latestDraft: NativeDraft | undefined
  let latestProjected: ProjectedComposerDraft | undefined
  let projectedFromDom = false
  let isLocked = false
  let mayQuote = true
  let generation = 0
  let glossaryNoticeSeq = 0
  let inflight: AbortController | undefined
  let suspendedSpan: ReturnType<NativeEditor['captureInsertion']> | undefined
  let lastNativeDictation: { readonly draftRev: number; readonly end: number; readonly omittedTailPeriod: '。' | '.' | '' } | undefined
  let view: NativePassageView = {}
  const listeners = new Set<() => void>()

  function notify(next: NativePassageView) {
    view = next
    for (const listener of listeners) listener()
  }

  const trackDictationReplace = (start: number, end: number, replacementLength: number, text: string, rev: number) => {
    if (!lastNativeDictation || rev !== lastNativeDictation.draftRev) return
    if (end <= lastNativeDictation.end) {
      const tailOmitted = end === lastNativeDictation.end
        ? resolveOmittedTailPeriod(
            text,
            lastNativeDictation.omittedTailPeriod,
            Boolean(lastNativeDictation.omittedTailPeriod),
            Boolean(lastNativeDictation.omittedTailPeriod),
          )
        : lastNativeDictation.omittedTailPeriod
      lastNativeDictation = {
        draftRev: rev + 1,
        end: lastNativeDictation.end + (replacementLength - (end - start)),
        omittedTailPeriod: tailOmitted,
      }
    } else if (start < lastNativeDictation.end) {
      lastNativeDictation = undefined
    }
  }

  const readDraft = () => {
    if (!latestDraft) {
      latestProjected = undefined
      projectedFromDom = false
      return undefined
    }
    const editor = options?.getEditor?.()
    if (editor?.isConnected) {
      projectedFromDom = true
      latestProjected = projectComposerDraft(editor, latestDraft)
      return latestProjected
    }
    projectedFromDom = false
    latestProjected = undefined
    return projectNativeDraft(latestDraft)
  }
  const refinement = createPassageRefinement(
    () => ({
      readDraft,
      isLocked: () => isLocked,
      // InputState omits quote offsets; decline edits that follow a possible block quote
      // when falling back to clipboard-text projection without a live editor DOM.
      // Reference chips have no text to refine and must survive a replacement.
      acceptRange: (draft, range) => (projectedFromDom || !(mayQuote && draft.text.slice(0, range.end).includes('> ')))
        && !draft.text.slice(range.start, range.end).includes(ATOM),
      replace(text, range) {
        const draft = readDraft()
        if (range.revision === undefined || draft?.revision !== range.revision) return { kind: 'failed' }
        const span = { start: range.start, end: range.end, draftRev: range.revision }
        const ok = actions.insertText(text, span)
        if (ok) trackDictationReplace(range.start, range.end, text.length, text, range.revision)
        return ok ? { kind: 'pending', pending: { fragment: text, afterRevision: range.revision } } : { kind: 'failed' }
      },
      replaceEdits(edits, revision) {
        const current = readDraft()
        const draftRev = revision ?? actions.captureInsertion().draftRev
        if (!current || current.revision !== draftRev) return { kind: 'failed' }
        let nextRev = draftRev
        let totalDelta = 0
        for (let i = edits.length - 1; i >= 0; i--) {
          const edit = edits[i]
          if (!actions.insertText(edit.text, { start: edit.start, end: edit.end, draftRev: nextRev })) {
            return { kind: 'failed' }
          }
          trackDictationReplace(edit.start, edit.end, edit.text.length, edit.text, nextRev)
          totalDelta += edit.text.length - (edit.end - edit.start)
          nextRev = actions.captureInsertion().draftRev
        }
        let next = current.text
        for (let i = edits.length - 1; i >= 0; i--) {
          next = next.slice(0, edits[i].start) + edits[i].text + next.slice(edits[i].end)
        }
        const start = edits[0].start
        const end = edits[edits.length - 1].end
        return { kind: 'pending', pending: { fragment: next.slice(start, end + totalDelta), afterRevision: draftRev } }
      },
    }),
    action => {
      if (action || view.action || view.polishing) {
        notify({
          ...(action ? { action } : {}),
          ...(view.glossaryNotice ? { glossaryNotice: view.glossaryNotice } : {}),
        })
      }
    },
  )

  function clear() {
    generation++
    latestDraft = undefined
    latestProjected = undefined
    projectedFromDom = false
    suspendedSpan = undefined
    lastNativeDictation = undefined
    inflight?.abort()
    inflight = undefined
    refinement.clear()
    if (view.polishing || view.action || view.settingsNotice || view.glossaryNotice) notify({})
  }

  const endPolishing = () => {
    if (!view.polishing) return
    const action = refinement.read()
    notify(action ? { action } : {})
  }

  /** Pause the current passage for a new recording without discarding it until new text lands. */
  function suspend() {
    view.settingsNotice?.dismiss()
    inflight?.abort()
    inflight = undefined
    try { suspendedSpan = actions.captureInsertion() } catch { suspendedSpan = undefined }
    refinement.suspend()
    endPolishing()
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
      return { scope, plan: forEditor(sessionId, controller.signal, t, getWorkspaceId?.()) }
    })
  }

  async function transcribe(request: unknown, signal: AbortSignal) {
    view.settingsNotice?.dismiss()
    inflight?.abort()
    const run = generation
    const workspaceId = getWorkspaceId?.()
    const planAbort = inflight = new AbortController()
    const release = () => {
      planAbort.abort()
      if (inflight === planAbort) inflight = undefined
      suspendedSpan = undefined
    }
    const settings = readSettings(AbortSignal.any([signal, planAbort.signal]))
    const transcript = await native(request, signal)
    if (!transcript.ok || !transcript.value.text.trim() || signal.aborted || run !== generation || planAbort.signal.aborted) {
      release()
      return transcript
    }
    const loaded = await settings
    if (run !== generation || signal.aborted || planAbort.signal.aborted) {
      release()
      return transcript
    }
    const postOpts: VoicePostProcessOptions = loaded
      ? { smartOmitPeriod: loaded.preferences.smartOmitPeriod, sentenceSeparator: loaded.preferences.sentenceSeparator }
      : DEFAULT_VOICE_POST_PROCESS
    const start = suspendedSpan
    let currentSpan: ReturnType<NativeEditor['captureInsertion']> | undefined
    try { currentSpan = actions.captureInsertion() } catch { /* handled below */ }
    const isContinuation = Boolean(
      lastNativeDictation
      && currentSpan
      && currentSpan.draftRev === lastNativeDictation.draftRev
      && currentSpan.start === lastNativeDictation.end
      && currentSpan.end === lastNativeDictation.end
      && (!start || (start.draftRev === currentSpan.draftRev && start.start === currentSpan.start && start.end === currentSpan.end)),
    )
    const rawText = transcript.value.text
    const { joinPrefix, precededByInlineSentence } = isContinuation && lastNativeDictation
      ? continuationJoinPrefix(lastNativeDictation.omittedTailPeriod, rawText, postOpts)
      : { joinPrefix: '', precededByInlineSentence: false }
    const formatted = postProcessTranscript(rawText, { ...postOpts, precededByInlineSentence })
    const original = formatted.text
    if (!original.trim()) {
      release()
      return transcript
    }
    const rawLast = formatted.sentences.at(-1)
    const stage1HadPeriod = Boolean(rawLast && isOmittablePeriod(rawLast.body, rawLast.terminal))
    const plan = loaded && loaded.preferences.mode !== 'raw' ? loaded : undefined
    if (!plan) {
      const payload = joinPrefix ? `${joinPrefix}${original}` : original
      const tailOmitted = formatted.omittedTailPeriod
      clear()
      if (!loaded) {
        const id = generation
        const dismiss = () => { if (view.settingsNotice?.id === id) notify({}) }
        notify({ settingsNotice: { id, dismiss } })
      }
      if (currentSpan) {
        lastNativeDictation = {
          draftRev: currentSpan.draftRev + 1,
          end: currentSpan.start + payload.length,
          omittedTailPeriod: tailOmitted,
        }
      }
      return payload !== rawText ? { ...transcript, value: { ...transcript.value, text: payload } } : transcript
    }
    const provider = createPlanProvider(sessionId, plan, t, planAbort.signal, workspaceId)
    const scope: PlanScope = { signal: planAbort.signal, abort: () => planAbort.abort(), current: () => run === generation }
    const { prepared, text: deliveryText } = await preparePassage(
      provider, original, AbortSignal.any([signal, planAbort.signal]),
      abort => notify({ polishing: { model: provider.model, abort } }), scope,
    )
    if (run !== generation || planAbort.signal.aborted) { release(); return transcript }
    if (signal.aborted) { release(); endPolishing(); return transcript }
    let span: ReturnType<NativeEditor['captureInsertion']>
    try { span = actions.captureInsertion() }
    catch { clear(); return transcript }
    const payload = joinPrefix ? `${joinPrefix}${deliveryText}` : deliveryText
    const tailOmitted = deliveryText === original
      ? formatted.omittedTailPeriod
      : resolveOmittedTailPeriod(deliveryText, formatted.omittedTailPeriod, stage1HadPeriod, postOpts.smartOmitPeriod === true)
    suspendedSpan = undefined
    const continueAt = !start || (start.draftRev === span.draftRev && start.start === span.start && start.end === span.end)
      ? { start: span.start, end: span.end, revision: span.draftRev, ...(joinPrefix ? { joinPrefix } : {}) } : undefined
    if (inflight === planAbort) inflight = undefined
    lastNativeDictation = { draftRev: span.draftRev + 1, end: span.start + payload.length, omittedTailPeriod: tailOmitted }
    refinement.attach(prepared, { pending: { fragment: payload, afterRevision: span.draftRev } }, false, continueAt)
    return payload !== rawText ? { ...transcript, value: { ...transcript.value, text: payload } } : transcript
  }

  function proactive(match?: GlossaryDraftMatch) {
    refinement.proactive(match, text => {
      const id = ++glossaryNoticeSeq
      const dismiss = () => {
        if (view.glossaryNotice?.id === id) {
          notify({
            ...(view.action ? { action: view.action } : {}),
            ...(view.polishing ? { polishing: view.polishing } : {}),
          })
        }
      }
      notify({
        ...(view.action ? { action: view.action } : {}),
        ...(view.polishing ? { polishing: view.polishing } : {}),
        glossaryNotice: { id, text, dismiss },
      })
    })
  }

  return {
    transcribe, apply: refinement.apply, applyGlossary: refinement.applyGlossary,
    proactive, projected: () => (readDraft(), latestProjected),
    toggleEdit: refinement.toggle, review: refinement.review,
    select, sync, suspend, clear, read: () => view,
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener) } },
  }
}

import * as React from 'react'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ComponentType } from 'react'
import { createPortal } from '@miorin/dsh-client-micro-ui/portal'
import { fetchBridge } from '@miorin/dsh-http-bridge/client'
import type { Context } from '@deepseek-ai/cordis'
import type { LocaleNamespaceMap, PropsRuntime, StoredEntry } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { VoiceGlossaryService } from '@miorin/dsh-voice-dictation'
import { createRefinementControls, refinementMessages } from '@miorin/dsh-voice-dictation/refinement-react'
import { createPassage, type Transcribe } from '../lib/passage.js'
import type { UI } from './settings.js'

const slot = 'conversation.input.activity'
type Props = PropsRuntime<typeof slot> & { transcribe: Transcribe }
type Selection = ReturnType<Props['inputActions']['captureInsertion']>
type WorkspaceCatalog = { readonly items: readonly { readonly workspaceId: string; readonly sessionIds: readonly string[] }[] }
type SpeechProvider = {
  readonly id: string
  readonly location?: string
  readonly preparation?: { readonly phase?: string }
}
type SpeechSnapshot = {
  readonly catalog?: {
    readonly selection?: { readonly providerId?: string }
    readonly providers?: readonly SpeechProvider[]
  } | null
}
type NativeInjected = {
  readonly hooks?: {
    readonly speechReadiness?: { readonly getSnapshot?: () => SpeechSnapshot }
  }
  readonly transcribe?: unknown
  readonly createRecording?: unknown
  readonly prepare?: (providerId: string) => unknown
}

function prewarmLocalRefine(): void {
  try {
    void fetchBridge(new URL('api/dictation-refine/local-models', document.baseURI), {
      method: 'POST',
      json: { action: 'wake' },
      signal: AbortSignal.timeout(3000),
    }).catch(() => {})
  } catch { /* best-effort prewarm */ }
}

function prewarmStandbyLocal(actions: NativeInjected): void {
  prewarmLocalRefine()
  const catalog = actions.hooks?.speechReadiness?.getSnapshot?.()?.catalog
  const providerId = catalog?.selection?.providerId
  if (!providerId || typeof actions.prepare !== 'function') return
  const provider = catalog?.providers?.find(item => item.id === providerId)
  if (provider?.location !== 'host-local' || provider.preparation?.phase !== 'standby') return
  try {
    const pending = actions.prepare(providerId)
    if (pending && typeof (pending as PromiseLike<unknown>).then === 'function') {
      void Promise.resolve(pending).catch(() => {})
    }
  } catch { /* best-effort prewarm */ }
}

const editorNear = (anchor: Element | null) =>
  anchor?.closest('[data-composer-card]')?.querySelector<HTMLElement>('[data-composer-input]')

function controls(
  ctx: Pick<Context, 'locale'>,
  ui: UI,
  getGlossary: () => VoiceGlossaryService | undefined,
  subscribeGlossary: (listener: () => void) => () => void,
  Native: ComponentType<Props> | undefined,
  onStart: () => void,
) {
  const { RefinementActivityRow, RefinementControls } = createRefinementControls(React, ui, createPortal)
  const subscribeLocale = (listener: () => void) => ctx.locale.subscribe?.(listener) ?? (() => {})
  const readLocale = () => ctx.locale.getSnapshot?.().active ?? ctx.locale.getLocale?.().active ?? 'en'

  function Recorder(props: Props) {
    const { inputActions, sessionId, transcribe, onActiveChange, useInput, useWorkspaces, locked } = props
    const locale = useSyncExternalStore(subscribeLocale, readLocale, readLocale)
    const glossaryService = useSyncExternalStore(subscribeGlossary, getGlossary, getGlossary)
    const messages = refinementMessages(locale)
    const workspaceId = useWorkspaces?.((catalog: WorkspaceCatalog) =>
      catalog?.items?.find(item => item.sessionIds?.includes(sessionId))?.workspaceId)
    const workspaceRef = useRef(workspaceId)
    workspaceRef.current = workspaceId
    const anchor = useRef<HTMLSpanElement>(null)
    const passage = useMemo(
      () => createPassage(
        sessionId,
        inputActions,
        transcribe,
        key => ctx.locale.bind('dsh-dictation-refine')(key),
        () => workspaceRef.current,
        { getEditor: () => editorNear(anchor.current) },
      ),
      [sessionId, inputActions, transcribe],
    )
    const view = useSyncExternalStore(passage.subscribe, passage.read)
    const [expanded, setExpanded] = useState(false)
    const [composing, setComposing] = useState(false)
    const [glossaryVersion, bumpGlossary] = useState(0)
    const [selected, setSelected] = useState<Selection>()
    const hadOffer = useRef(false)
    const draft = useInput(state => (view.polishing || view.action || selected || Boolean(glossaryService)) ? state : undefined)
    const active = useCallback((value: boolean) => {
      if (value) {
        passage.suspend()
        onStart()
      }
      setExpanded(value)
      onActiveChange(value)
    }, [onActiveChange, passage])
    useEffect(() => {
      if (!glossaryService) return
      return glossaryService.subscribe(() => bumpGlossary(n => n + 1))
    }, [glossaryService])
    useEffect(() => {
      const editor = editorNear(anchor.current)
      if (!editor) return
      const start = () => setComposing(true)
      const end = () => setComposing(false)
      editor.addEventListener('compositionstart', start)
      editor.addEventListener('compositionend', end)
      return () => {
        editor.removeEventListener('compositionstart', start)
        editor.removeEventListener('compositionend', end)
      }
    }, [])
    useLayoutEffect(() => passage.clear, [passage])
    // Lexical commits the DOM selection to its own state first. Read the result one frame later.
    useEffect(() => {
      if (!Native) return
      let frame = 0
      const read = () => {
        cancelAnimationFrame(frame)
        frame = requestAnimationFrame(() => {
          const editor = editorNear(anchor.current), dom = document.getSelection()
          const inside = editor && !editor.hasAttribute('data-composer-composing') && dom && !dom.isCollapsed
            && editor.contains(dom.anchorNode) && editor.contains(dom.focusNode)
          const next = inside ? inputActions.captureInsertion() : undefined
          setSelected(last => !next || next.end === next.start ? undefined
            : last?.start === next.start && last.end === next.end && last.draftRev === next.draftRev ? last : next)
        })
      }
      document.addEventListener('selectionchange', read)
      return () => { cancelAnimationFrame(frame); document.removeEventListener('selectionchange', read) }
    }, [inputActions])
    // Keep this order: locate the passage in the new draft, then follow the selection.
    useLayoutEffect(() => {
      if (draft) passage.sync(draft, expanded, locked, !!editorNear(anchor.current)?.querySelector('[data-composer-quote]'))
    }, [draft, expanded, locked, passage])
    useLayoutEffect(() => passage.select(expanded ? undefined : selected), [draft, expanded, passage, selected])
    const polishing = expanded ? view.polishing : undefined
    useLayoutEffect(() => {
      if (expanded || composing || locked || Boolean(polishing) || !glossaryService) {
        hadOffer.current = false
        passage.proactive(undefined)
        return
      }
      const run = () => {
        const projected = passage.projected()
        if (!projected?.text) {
          hadOffer.current = false
          passage.proactive(undefined)
          return
        }
        const match = glossaryService.match({
          sessionId: sessionId || undefined,
          workspaceId: workspaceId ?? null,
          text: projected.text,
          protectedRanges: projected.protectedRanges,
        })
        hadOffer.current = Boolean(match && match.patches.length > 0)
        passage.proactive(match)
      }
      if (hadOffer.current && draft && draft.draft.length <= 4096) {
        run()
        return
      }
      const timer = window.setTimeout(run, 160)
      return () => window.clearTimeout(timer)
    }, [draft, expanded, composing, locked, polishing, glossaryService, glossaryVersion, passage, sessionId, workspaceId])
    const activity = useRef<HTMLDivElement>(null)
    // Let focused controls handle Escape first. The native recorder's document
    // listener discards the transcript even when another control consumed Escape.
    useLayoutEffect(() => {
      if (!polishing) return
      const keep = (event: KeyboardEvent) => {
        if (event.key !== 'Escape') return
        event.stopPropagation()
        if (event.isComposing || event.defaultPrevented || event.repeat || event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) return
        if (ui.isBehindModal(activity.current)) {
          event.preventDefault()
          return ui.closeTopModal(document)
        }
        if (event.target instanceof Element && event.target.closest('input,textarea,[contenteditable=true]:not([data-composer-input])')) return
        event.preventDefault()
        polishing.abort()
      }
      document.body.addEventListener('keydown', keep)
      return () => document.body.removeEventListener('keydown', keep)
    }, [polishing])
    return <>
      <span ref={anchor} hidden />
      {view.settingsNotice && <ui.Toast key={view.settingsNotice.id}
        text={ctx.locale.bind('dsh-dictation-refine')('settingsUnavailable')} onDone={view.settingsNotice.dismiss} />}
      {view.glossaryNotice && ui.Toast && <ui.Toast key={`glossary-${view.glossaryNotice.id}`}
        text={view.glossaryNotice.text} onDone={view.glossaryNotice.dismiss} />}
      {!expanded && view.action && (
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4, marginInlineEnd: Native ? 4 : 0 }}>
          <RefinementControls action={view.action} apply={() => void passage.apply()}
            applyGlossary={() => void passage.applyGlossary()} toggle={passage.toggleEdit}
            review={passage.review} editor={() => editorNear(anchor.current)}
            chips={passage.projected()?.chips ?? draft?.occurrences.map(chip => chip.label)}
            disabled={locked} messages={messages} />
        </span>
      )}
      {Native && <div style={{ display: polishing ? 'none' : 'contents' }}>
        <Native {...props} transcribe={passage.transcribe} onActiveChange={active} />
      </div>}
      {polishing && <RefinementActivityRow rowRef={activity} model={polishing.model} onKeep={polishing.abort} messages={messages} />}
    </>
  }
  return function Voice(props: Props) { return <Recorder key={props.sessionId} {...props} /> }
}

const standaloneTranscribe: Transcribe = async () => ({ ok: false })

// DSH 0.3.0-rc.4 voice-input/src/client/mount.ts registers one activity. Delegate only
// that entry, including its locale and injected observables. Respect other slot winners.
export function registerVoice(ctx: Pick<Context, 'locale' | 'slots' | 'inject'>, ui: UI) {
  let component: ComponentType<Props> | undefined
  let wrappedNative = false
  let glossaryService: VoiceGlossaryService | undefined
  const glossaryListeners = new Set<() => void>()
  const getGlossary = () => glossaryService
  const subscribeGlossary = (listener: () => void) => {
    glossaryListeners.add(listener)
    return () => { glossaryListeners.delete(listener) }
  }
  const notifyGlossary = () => {
    for (const listener of [...glossaryListeners]) listener()
  }
  ctx.slots.inject(slot, () => {
    const slots = ctx.slots
    let native: StoredEntry | undefined
    let standalone = false
    let release: (() => void) | undefined
    let reconciling = false
    let dirty = false
    const failed = new WeakSet<StoredEntry>()
    function drop() {
      const prev = release
      release = undefined
      native = undefined
      component = undefined
      wrappedNative = false
      standalone = false
      prev?.()
    }
    function reconcile() {
      if (reconciling) { dirty = true; return }
      reconciling = true
      try {
        do {
          dirty = false
          const entries = slots.entriesOfSlot(slot)
          const winner = entries[0]
          if (native && winner?.component === component && slots.entries(slot).includes(native)) continue
          if (native && winner === native && slots.entries(slot).some(e => e.component === component)) failed.add(native)
          if (standalone && winner?.component === component && entries.length === 1 && glossaryService !== undefined) continue
          drop()
          const current = slots.entriesOfSlot(slot)
          const entry = current[0]
          if (entry && !failed.has(entry) && entry.locale === 'voice-input' && !entry.store && !entry.children
            && typeof entry.component === 'function' && (entry.options.priority ?? 0) === 0
            && !slots.entries(slot).some(e => e.options.priority === -1)) {
            const actions = entry.inject?.() as NativeInjected | undefined
            if (!actions?.hooks || typeof actions.transcribe !== 'function' || typeof actions.createRecording !== 'function') continue
            native = entry
            wrappedNative = true
            component = controls(ctx, ui, getGlossary, subscribeGlossary, entry.component as ComponentType<Props>,
              () => prewarmStandbyLocal(actions))
            release = slots.register({ name: slot, priority: -1, locale: entry.locale as keyof LocaleNamespaceMap,
              inject: () => actions as Pick<Props, 'transcribe'> }, component)
          } else if (current.length === 0 && glossaryService !== undefined) {
            standalone = true
            wrappedNative = false
            component = controls(ctx, ui, getGlossary, subscribeGlossary, undefined, () => {})
            release = slots.register({ name: slot, priority: 10, locale: 'dsh-dictation-refine',
              inject: () => ({ transcribe: standaloneTranscribe }) }, component)
          }
        } while (dirty)
      } finally {
        reconciling = false
      }
    }
    const unsubscribe = slots.subscribe(slot, reconcile)
    const disposeGlossary = ctx.inject(['miorinDraftGlossary'], scope => {
      glossaryService = (scope as unknown as { miorinDraftGlossary: VoiceGlossaryService }).miorinDraftGlossary
      notifyGlossary()
      reconcile()
      return () => {
        glossaryService = undefined
        notifyGlossary()
        reconcile()
      }
    })
    reconcile()
    return () => {
      unsubscribe()
      disposeGlossary.dispose()
      drop()
    }
  })
  return {
    subscribe: (listener: () => void) => ctx.slots.subscribe(slot, listener),
    read: () => wrappedNative && !!component && ctx.slots.entriesOfSlot(slot)[0]?.component === component,
  }
}

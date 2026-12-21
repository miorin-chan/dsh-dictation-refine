import * as React from 'react'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ComponentType } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type { LocaleNamespaceMap, PropsRuntime, StoredEntry } from '@deepseek-ai/dsh-client-ui-slots/client'
import { createRefinementControls, refinementMessages } from '@miorin/dsh-voice-dictation/refinement-react'
import { createPassage, type Transcribe } from '../lib/passage.js'
import { InlineDiff } from './inline-diff.js'
import { editorNear, markRanges, type MarkRanges } from './surface.js'
import type { UI } from './settings.js'

const slot = 'conversation.input.activity'
type Props = PropsRuntime<typeof slot> & { transcribe: Transcribe }
type Selection = ReturnType<Props['inputActions']['captureInsertion']>
type WorkspaceCatalog = { readonly items: readonly { readonly workspaceId: string; readonly sessionIds: readonly string[] }[] }

function controls(ctx: Context, ui: UI, Native: ComponentType<Props>) {
  const { RefinementActivityRow, RefinementControls } = createRefinementControls(React, ui)
  const subscribeLocale = (listener: () => void) => ctx.locale.subscribe?.(listener) ?? (() => {})
  const readLocale = () => ctx.locale.getSnapshot?.().active ?? ctx.locale.getLocale?.().active ?? 'en'

  function Recorder(props: Props) {
    const { inputActions, sessionId, transcribe, onActiveChange, useInput, useWorkspaces, locked } = props
    const locale = useSyncExternalStore(subscribeLocale, readLocale, readLocale)
    const messages = refinementMessages(locale)
    const workspaceId = useWorkspaces?.((catalog: WorkspaceCatalog) =>
      catalog?.items?.find(item => item.sessionIds?.includes(sessionId))?.workspaceId)
    const workspaceRef = useRef(workspaceId)
    workspaceRef.current = workspaceId
    const appleLabel = useCallback(() => ctx.locale.bind('dsh-dictation-refine')('apple'), [])
    const passage = useMemo(
      () => createPassage(sessionId, inputActions, transcribe, appleLabel, () => workspaceRef.current),
      [sessionId, inputActions, transcribe, appleLabel],
    )
    const view = useSyncExternalStore(passage.subscribe, passage.read)
    const [expanded, setExpanded] = useState(false)
    const anchor = useRef<HTMLSpanElement>(null)
    const [selected, setSelected] = useState<Selection>()
    const [marked, setMarked] = useState<{ editor: HTMLElement; ranges: MarkRanges }>()
    const draft = useInput(state => (view.polishing || view.action || selected) ? state : undefined)
    const active = useCallback((value: boolean) => {
      if (value) passage.clear()
      setExpanded(value)
      onActiveChange(value)
    }, [onActiveChange, passage])
    useLayoutEffect(() => passage.clear, [passage])
    // Lexical commits the DOM selection to its own state first. Read the result one frame later.
    useEffect(() => {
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
    // Keep this order: locate the passage in the new draft, then follow the selection and the marks.
    useLayoutEffect(() => {
      if (draft) passage.sync(draft, expanded, locked, !!editorNear(anchor.current)?.querySelector('[data-composer-quote]'))
    }, [draft, expanded, locked, passage])
    useLayoutEffect(() => passage.select(expanded ? undefined : selected), [draft, expanded, passage, selected])
    useLayoutEffect(() => {
      const editor = editorNear(anchor.current), located = draft && !expanded && passage.locate()
      const ranges = editor && located ? markRanges(editor, draft, located) : undefined
      setMarked(editor && ranges?.size ? { editor, ranges } : undefined)
    }, [draft, expanded, passage, view])
    const polishing = expanded ? view.polishing : undefined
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
      <div style={{ display: polishing ? 'none' : 'contents' }}>
        <Native {...props} transcribe={passage.transcribe} onActiveChange={active} />
      </div>
      {polishing && <RefinementActivityRow rowRef={activity} model={polishing.model} onKeep={polishing.abort} messages={messages} />}
      {!expanded && view.action && (
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4, marginInlineStart: 4 }}>
          <RefinementControls action={view.action} apply={() => void passage.apply()} toggle={passage.toggleEdit}
            disabled={locked} messages={messages} />
        </span>
      )}
      {marked && <InlineDiff {...marked} toggle={passage.toggleEdit} disabled={locked} messages={messages} />}
    </>
  }
  return function Voice(props: Props) { return <Recorder key={props.sessionId} {...props} /> }
}

// DSH 0.3.0-rc.4 voice-input/src/client/mount.ts registers one activity. Delegate only
// that entry, including its locale and injected observables. Respect other slot winners.
export function registerVoice(ctx: Context, ui: UI) {
  let component: ComponentType<Props> | undefined
  ctx.slots.inject(slot, () => {
    const slots = ctx.slots
    let native: StoredEntry | undefined
    let release: (() => void) | undefined
    const failed = new WeakSet<StoredEntry>()
    function reconcile() {
      const winner = slots.entriesOfSlot(slot)[0]
      if (native && winner?.component === component && slots.entries(slot).includes(native)) return
      if (native && winner === native && slots.entries(slot).some(e => e.component === component)) failed.add(native)
      release?.()
      release = undefined
      native = undefined
      const entry = slots.entriesOfSlot(slot)[0]
      if (!entry || failed.has(entry) || entry.locale !== 'voice-input' || entry.store || entry.children
        || typeof entry.component !== 'function' || (entry.options.priority ?? 0) !== 0
        || slots.entries(slot).some(e => e.options.priority === -1)) return
      const actions = entry.inject?.()
      if (!actions?.hooks || typeof actions.transcribe !== 'function' || typeof actions.createRecording !== 'function') return
      native = entry
      component = controls(ctx, ui, entry.component as ComponentType<Props>)
      release = slots.register({ name: slot, priority: -1, locale: entry.locale as keyof LocaleNamespaceMap,
        inject: () => actions as Pick<Props, 'transcribe'> }, component)
    }
    const unsubscribe = slots.subscribe(slot, reconcile)
    reconcile()
    return () => { unsubscribe(); release?.(); component = undefined }
  })
  return {
    subscribe: (listener: () => void) => ctx.slots.subscribe(slot, listener),
    read: () => !!component && ctx.slots.entriesOfSlot(slot)[0]?.component === component,
  }
}

import { useCallback, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ComponentType } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type { LocaleNamespaceMap, PropsRuntime, StoredEntry } from '@deepseek-ai/dsh-client-ui-slots/client'
import { createPassage, type Passage, type Transcribe } from '../lib/passage.js'
import { modelName, type UI } from './settings.js'

const slot = 'conversation.input.activity'
type Props = PropsRuntime<typeof slot> & { transcribe: Transcribe }

function History({ redo, warn }: { redo: boolean; warn: boolean }) {
  return <svg aria-hidden="true" width="20" height="20" viewBox="0 0 20 20" fill="none">
    <path d="M7.5 3 3 7.5 7.5 12 M3 7.5h9a5 5 0 0 1 0 10H8" transform={redo ? 'translate(20 0) scale(-1 1)' : undefined}
      stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" />
    {warn && <circle cx="16" cy="3.25" r="3" fill="var(--dsw-alias-state-warn-primary)" />}
  </svg>
}

function controls(ctx: Context, ui: UI, Native: ComponentType<Props>) {
  const { Button, Tooltip, StateDot, Modal, IconCompareSplitOutlineRegular, IconSparkleRegular, IconRefreshOutlineRegular } = ui
  const size = { width: 28, height: 28, flexShrink: 0, padding: 0, marginInlineStart: 4 }
  function Action({ entry, apply, locked }: { entry: Passage; apply(): void; locked: boolean }) {
    const t = ctx.locale.bind('dsh-dictation-refine')
    const [open, show] = useState(false)
    const { original, result, showing, running, plan } = entry
    const model = modelName(plan.preferences, t('apple'))
    const versions = result?.status === 'polished'
    const redo = showing === 'original'
    const warn = versions && !redo && !!result.items.length
    const status = result?.status
    const message = status === 'timeout' ? t('lastTimeout') : status === 'failed' ? t('lastFailed')
      : status === 'stale' ? t('stale') : status === 'unchanged' ? t('unchanged') : ''
    const label = running ? `${t('busy')} · ${t('keep')}` : versions ? t(redo ? 'redo' : 'undo')
      : status === 'stale' || status === 'unchanged' ? message : [message, t('refine')].filter(Boolean).join(' · ')
    const details = status === 'unchanged' || status === 'stale'
    const hint = [label, model, warn ? t('warning') : '', details ? t('compare') : !versions && plan.preferences.terms ? t('terms') : ''].filter(Boolean).join(' · ')
    const compare = `${t('compare')} · ${model}`
    const icon = running ? <StateDot state="ongoing" /> : versions ? <History redo={redo} warn={warn} />
      : details ? <IconCompareSplitOutlineRegular size={18} /> : message ? <IconRefreshOutlineRegular size={18} /> : <IconSparkleRegular size={18} />
    return <>
      <span role="status" style={{ position: 'absolute', width: 1, height: 1, overflow: 'hidden', clipPath: 'inset(50%)' }}>{hint}</span>
      <Tooltip label={hint} side="top" align="end" portal>
        <Button size="sm" type="button" style={running ? { marginInlineStart: 4 } : size} aria-label={hint}
          aria-haspopup={details ? 'dialog' : undefined} disabled={locked && !running}
          onMouseDown={e => e.preventDefault()} onClick={() => details ? show(true) : apply()}>{icon}{running && t('keep')}</Button>
      </Tooltip>
      {versions && <Tooltip label={compare} side="top" align="end" portal>
        <Button size="sm" type="button" style={size} aria-label={compare} aria-haspopup="dialog" onClick={() => show(true)}>
          <IconCompareSplitOutlineRegular size={18} />
        </Button>
      </Tooltip>}
      {open && result && <Modal open onClose={() => show(false)} title={t('compare')} closeLabel={t('cancel')}>
        <div style={{ maxHeight: '58dvh', overflowY: 'auto', overflowWrap: 'anywhere', fontSize: 13, lineHeight: 1.6 }}>
          <div style={{ color: 'var(--dsw-alias-label-secondary)' }}>{model} · {result.termCount ? `${t('included')} ${result.termCount}` : t('none')}</div>
          {message && <p>{message}</p>}
          {!!result.items.length && <section style={{ marginBlock: 12 }}>
            <strong style={{ color: 'var(--dsw-alias-state-warn-primary)' }}>{t('warning')}</strong>
            {result.items.map(({ before, after }, i) => <div key={i}>{before} → {after}</div>)}
          </section>}
          <h4>{t('before')}</h4><p style={{ whiteSpace: 'pre-wrap' }}>{original}</p>
          {versions && <><h4>{t('after')}</h4><p style={{ whiteSpace: 'pre-wrap' }}>{result.text}</p></>}
        </div>
      </Modal>}
    </>
  }

  function Recorder(props: Props) {
    const { inputActions, sessionId, transcribe, onActiveChange, useInput } = props
    const passage = useMemo(() => createPassage(sessionId, inputActions, transcribe), [sessionId, inputActions, transcribe])
    const entry = useSyncExternalStore(passage.subscribe, passage.read)
    const [expanded, setExpanded] = useState(false)
    const draft = useInput(state => entry ? state : undefined)
    const active = useCallback((value: boolean) => {
      if (value) passage.clear()
      setExpanded(value)
      onActiveChange(value)
    }, [onActiveChange, passage])
    useLayoutEffect(() => passage.clear, [passage])
    useLayoutEffect(() => { if (draft) passage.sync(draft, expanded) }, [draft, entry, expanded, passage])
    const polishing = expanded && entry?.running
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
    const t = ctx.locale.bind('dsh-dictation-refine')
    return <>
      <div style={{ display: polishing ? 'none' : 'contents' }}>
        <Native {...props} transcribe={passage.transcribe} onActiveChange={active} />
      </div>
      {polishing && entry && <div ref={activity} style={{ display: 'flex', alignItems: 'center', gap: 8, width: '100%', minWidth: 0 }}>
        <StateDot state="ongoing" />
        <span role="status" style={{ flex: 1, fontSize: 12, color: 'var(--dsw-alias-label-secondary)', overflow: 'hidden', whiteSpace: 'nowrap', textOverflow: 'ellipsis' }}>
          {t('busy')} · {modelName(entry.plan.preferences, t('apple'))}
        </span>
        <Button size="sm" type="button" onClick={() => polishing.abort()}>{t('keep')}</Button>
      </div>}
      {!expanded && entry && <Action entry={entry} locked={props.locked} apply={() => void passage.apply(entry)} />}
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

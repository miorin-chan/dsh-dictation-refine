import { useCallback, useEffect, useMemo, useState, useSyncExternalStore, type ComponentType } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type { LocaleNamespaceMap, PropsRuntime, StoredEntry } from '@deepseek-ai/dsh-client-ui-slots/client'
import { noticeStore, recordingActions } from '../lib/voice-insertion.js'
import { draftNamespace } from '../lib/draft.js'
import { createReviewControl } from './review.js'
import type { UI } from './settings.js'

const ns = 'dsh-dictation-refine-warning'
const labels = {
  zh: { undo: '撤销本次润色', redo: '重做本次润色', title: '核对口述变化', before: '原文', after: '润色后', retry: '润色本次听写', busy: '正在润色本次听写…', failed: '已保留原文，点按再次润色' },
  en: { undo: 'Undo refinement', redo: 'Redo refinement', title: 'Check dictation changes', before: 'Original', after: 'Refined', retry: 'Refine this dictation', busy: 'Refining dictation…', failed: 'Original kept. Try refining again' },
  ja: { undo: '推敲を元に戻す', redo: '推敲をやり直す', title: '音声入力の変更を確認', before: '元の文', after: '編集後', retry: '今回の音声入力を推敲する', busy: '推敲中…', failed: '原文を保持しました。もう一度推敲する' },
  de: { undo: 'Überarbeitung rückgängig machen', redo: 'Überarbeitung wiederherstellen', title: 'Änderungen am Diktat prüfen', before: 'Original', after: 'Überarbeitet', retry: 'Dieses Diktat überarbeiten', busy: 'Diktat wird überarbeitet…', failed: 'Original beibehalten. Erneut überarbeiten' },
  es: { undo: 'Deshacer revisión', redo: 'Rehacer revisión', title: 'Revisar cambios del dictado', before: 'Original', after: 'Revisado', retry: 'Revisar este dictado', busy: 'Revisando el dictado…', failed: 'Se conservó el original. Volver a revisar' },
  fr: { undo: 'Annuler la révision', redo: 'Rétablir la révision', title: 'Vérifier les modifications de la dictée', before: 'Original', after: 'Révisé', retry: 'Réviser cette dictée', busy: 'Révision en cours…', failed: 'Original conservé. Réessayer' },
  pt: { undo: 'Desfazer revisão', redo: 'Refazer revisão', title: 'Conferir alterações no ditado', before: 'Original', after: 'Revisado', retry: 'Revisar este ditado', busy: 'Revisando o ditado…', failed: 'Original mantido. Revisar novamente' },
  ru: { undo: 'Отменить правку', redo: 'Повторить правку', title: 'Проверить изменения в диктовке', before: 'Исходный текст', after: 'После правки', retry: 'Исправить эту диктовку', busy: 'Правка диктовки…', failed: 'Исходный текст сохранён. Повторить правку' },
}
declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap { [ns]: keyof typeof labels.en }
}

const activity = 'conversation.input.activity'
type VoiceProps = PropsRuntime<typeof activity> & { transcribe: Parameters<typeof recordingActions>[1] }

// The host icon set has no undo/redo pair. Mirror the same curved arrow for both directions.
function historyIcon(redo: boolean, warning: boolean) {
  return <svg aria-hidden="true" width="20" height="20" viewBox="0 0 20 20" fill="none">
    <path d="M7.5 3 3 7.5 7.5 12 M3 7.5h9a5 5 0 0 1 0 10H8" transform={redo ? 'translate(20 0) scale(-1 1)' : undefined}
      stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" />
    {warning && <circle cx="16" cy="3.25" r="3" fill="var(--dsw-alias-state-warn-primary)" />}
  </svg>
}

// DSH 0.3.0-rc.4, experimental voice-input/src/client/mount.ts. Delegate rendering, microphone
// access, cancellation, conflict recovery and locale to the registered component, without mutating it.
function followVoice(ctx: Context, select: (id: string) => void, setWrapped: (active: boolean) => void,
  { store, DictationAction, ReviewControl }: ReturnType<typeof createControls>) {
  const slots = ctx.slots
  const failed = new WeakSet<StoredEntry>()
  let native: StoredEntry | undefined
  let dispose: (() => void) | undefined
  let unsubscribe: (() => void) | undefined
  let component: ComponentType<VoiceProps> | undefined
  function reconcile() {
    const winner = slots.entriesOfSlot(activity)[0]
    if (native && winner?.component === component && slots.entries(activity).includes(native)) return
    // The slots service demotes a broken renderer. Leave the original in charge until it is replaced.
    if (native && winner === native && slots.entries(activity).some(e => e.component === component)) failed.add(native)
    dispose?.()
    unsubscribe?.()
    unsubscribe = undefined
    dispose = undefined
    native = undefined
    setWrapped(false)
    const entry = slots.entriesOfSlot(activity)[0]
    if (!entry || failed.has(entry) || entry.locale !== 'voice-input' || entry.children || entry.store || typeof entry.component !== 'function'
      || (entry.options.priority ?? 0) !== 0 || slots.entries(activity).some(e => e.options.priority === -1)) return
    const actions = entry.inject?.()
    if (!actions || typeof actions.transcribe !== 'function' || typeof actions.createRecording !== 'function' || !actions.hooks) return
    const Native = entry.component as ComponentType<VoiceProps>
    // Reuse the native readiness mirror. Progress updates do not change the selected id.
    const { speechReadiness } = actions.hooks as { speechReadiness?: {
      getSnapshot(): { catalog?: { selection: { providerId: string } } | null }
      subscribe(fn: () => void): () => void
    } }
    if (speechReadiness) {
      const update = () => select(speechReadiness.getSnapshot().catalog?.selection.providerId ?? '')
      unsubscribe = speechReadiness.subscribe(update)
      update()
    }
    native = entry
    component = function Recording(props: VoiceProps) {
      const scoped = useMemo(() => recordingActions(props.inputActions, props.transcribe, store),
        [props.sessionId, props.inputActions, props.transcribe])
      const { inputActions, onActiveChange } = props
      const [recording, setRecording] = useState(false)
      const activityChanged = useCallback((active: boolean) => {
        if (active) store.publish(inputActions)
        setRecording(active)
        onActiveChange(active)
      }, [inputActions, onActiveChange])
      return <>
        <Native {...props} {...scoped} onActiveChange={activityChanged} />
        <DictationAction key={`action-${props.sessionId}`} inputActions={inputActions} useInput={props.useInput} locked={props.locked} />
        {ReviewControl && <ReviewControl key={props.sessionId} {...props} locked={props.locked || recording} />}
      </>
    }
    dispose = slots.register({ name: activity, priority: -1, locale: entry.locale as keyof LocaleNamespaceMap,
      inject: () => actions as Pick<VoiceProps, 'transcribe'> }, component)
    setWrapped(true)
  }
  const stop = slots.subscribe(activity, reconcile)
  reconcile()
  return () => { stop(); unsubscribe?.(); dispose?.(); select(''); setWrapped(false) }
}

function createControls(ctx: Context, ui?: UI) {
  const ready = ui && ['Button', 'Checkbox', 'Modal', 'IconEditOutlineRegular'].every(key => ui[key as keyof UI])
  const store = noticeStore(undefined, !!ready)
  const ReviewControl = ready ? createReviewControl(ctx, ui, store) : undefined
  function DictationAction({ inputActions, useInput, locked }: Pick<VoiceProps, 'inputActions' | 'useInput' | 'locked'>) {
    const t = ctx.locale.bind(ns)
    const notice = useSyncExternalStore(store.subscribe, () => store.read(inputActions))
    const revision = useInput(state => notice ? state.draftRev : undefined)
    useEffect(() => () => store.publish(inputActions), [inputActions])
    useEffect(() => {
      if (notice && notice.revision !== revision && store.read(inputActions) === notice
        && inputActions.captureInsertion().draftRev !== notice.revision) store.publish(inputActions)
    }, [inputActions, notice, revision])
    if (!notice || notice.revision !== revision) return null
    const retry = 'ticket' in notice
    const versions = 'showing' in notice
    if (versions && notice.original === notice.refined) return null
    const passive = 'items' in notice
    const redo = versions && notice.showing === 'original'
    const warning = versions && !redo && notice.warning
    const busy = retry && !!notice.running
    const label = versions ? t(redo ? 'redo' : 'undo') : retry ? t(busy ? 'busy' : notice.failed ? 'failed' : 'retry') : t('title')
    let hint = label
    let accessibleLabel = warning ? `${label} · ${t('title')}` : label
    // Only standalone warnings lack an original that can be compared in the editor.
    if (passive) {
      for (const { before, after } of notice.items) {
        hint += `\n${before || '∅'} → ${after || '∅'}`
        accessibleLabel += ` · ${t('before')} ${before || '∅'} · ${t('after')} ${after || '∅'}`
      }
    }
    const Icon = retry ? notice.failed ? ui?.IconRefreshOutlineRegular : ui?.IconSparkleRegular : ui?.IconWarningTriangleOutlineRegular
    const StateDot = ui?.StateDot
    const Tooltip = ui?.Tooltip
    const Button = ui?.Button
    const props = { 'aria-label': accessibleLabel, title: Tooltip ? undefined : hint,
      'aria-busy': busy, 'aria-disabled': busy || (!passive && locked), disabled: !passive && locked,
      onClick: passive || busy || locked ? undefined : () => {
        if (versions) store.toggle(inputActions, notice)
        else if (retry) void store.retry(inputActions, notice)
      },
      onMouseDown: (event: React.MouseEvent) => event.preventDefault(),
      style: { width: 28, height: 28, flexShrink: 0, padding: 0, marginInlineStart: 4,
        color: passive ? 'var(--dsw-alias-state-warn-primary)' : undefined } }
    const icon = versions ? historyIcon(redo, warning) : busy ? StateDot ? <StateDot state="ongoing" size={16} /> : '…'
      : Icon ? <Icon size={18} /> : retry ? notice.failed ? '↻' : '✦' : '⚠'
    const trigger = Button ? <Button type="button" size="sm" {...props}>{icon}</Button>
      : <button type="button" {...props}>{icon}</button>
    return Tooltip ? <Tooltip side="top" align="end" portal openOnClick={passive} maxWidth={360}
      label={hint}>{trigger}</Tooltip> : trigger
  }
  return { store, DictationAction, ReviewControl }
}

export function registerDictationAction(ctx: Context, ui?: UI) {
  let selected = ''
  const listeners = new Set<() => void>()
  function select(id: string) {
    if (selected === id) return
    selected = id
    for (const listener of listeners) listener()
  }
  ctx.effect(() => ctx.locale.register(ns, labels))
  const controls = createControls(ctx, ui)
  const { DictationAction, ReviewControl } = controls
  let wrapped = false
  const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } }
  function setWrapped(active: boolean) {
    if (wrapped === active) return
    wrapped = active
    for (const listener of listeners) listener()
  }
  if (typeof ctx.slots.subscribe === 'function' && typeof ctx.slots.entries === 'function'
    && typeof ctx.slots.entriesOfSlot === 'function') ctx.slots.inject(activity, () => followVoice(ctx, select, setWrapped, controls))
  // Plain drafts remain reviewable when the native microphone is absent or cannot be wrapped.
  const name = 'conversation.input.right'
  if (ReviewControl) ctx.slots.inject(name, () => ctx.slots.register({ name, id: draftNamespace, order: 25 }, props => {
    const hidden = useSyncExternalStore(subscribe, () => wrapped)
    return hidden ? null : <>
      <DictationAction key={`action-${props.sessionId}`} inputActions={props.inputActions} useInput={props.useInput} locked={false} />
      <ReviewControl key={props.sessionId} {...props} />
    </>
  }))
  return {
    read: () => selected,
    subscribe,
  }
}

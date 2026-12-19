import { useCallback, useEffect, useMemo, useSyncExternalStore, type ComponentType } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type { LocaleNamespaceMap, PropsRuntime, StoredEntry } from '@deepseek-ai/dsh-client-ui-slots/client'
import { noticeStore, recordingActions } from '../lib/voice-insertion.js'
import type { UI } from './settings.js'

const ns = 'dsh-dictation-refine-warning'
const labels = {
  zh: { title: '核对口述变化', before: '原文', after: '润色后', retry: '自动润色未完成，点按润色本次听写', busy: '正在润色本次听写…', failed: '已保留原文，点按再次润色' },
  en: { title: 'Check dictation changes', before: 'Original', after: 'Refined', retry: 'Automatic refinement failed. Refine this dictation', busy: 'Refining dictation…', failed: 'Original kept. Try refining again' },
  ja: { title: '音声入力の変更を確認', before: '元の文', after: '編集後', retry: '自動推敲に失敗しました。今回の音声入力を推敲する', busy: '推敲中…', failed: '原文を保持しました。もう一度推敲する' },
  de: { title: 'Änderungen am Diktat prüfen', before: 'Original', after: 'Überarbeitet', retry: 'Automatische Überarbeitung fehlgeschlagen. Dieses Diktat überarbeiten', busy: 'Diktat wird überarbeitet…', failed: 'Original beibehalten. Erneut überarbeiten' },
  es: { title: 'Revisar cambios del dictado', before: 'Original', after: 'Revisado', retry: 'Falló la revisión automática. Revisar este dictado', busy: 'Revisando el dictado…', failed: 'Se conservó el original. Volver a revisar' },
  fr: { title: 'Vérifier les modifications de la dictée', before: 'Original', after: 'Révisé', retry: 'Échec de la révision automatique. Réviser cette dictée', busy: 'Révision en cours…', failed: 'Original conservé. Réessayer' },
  pt: { title: 'Conferir alterações no ditado', before: 'Original', after: 'Revisado', retry: 'A revisão automática falhou. Revisar este ditado', busy: 'Revisando o ditado…', failed: 'Original mantido. Revisar novamente' },
  ru: { title: 'Проверить изменения в диктовке', before: 'Исходный текст', after: 'После правки', retry: 'Автоправка не удалась. Исправить эту диктовку', busy: 'Правка диктовки…', failed: 'Исходный текст сохранён. Повторить правку' },
}
declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap { [ns]: keyof typeof labels.en }
}

const activity = 'conversation.input.activity'
type Store = ReturnType<typeof noticeStore>
type VoiceProps = PropsRuntime<typeof activity> & { transcribe: Parameters<typeof recordingActions>[1] }

// DSH 0.3.0-rc.4, experimental voice-input/src/client/mount.ts. Delegate rendering, microphone
// access, cancellation, conflict recovery and locale to the registered component, without mutating it.
function followVoice(ctx: Context, ui?: UI) {
  const slots = ctx.slots
  const store = noticeStore()
  const t = ctx.locale.bind(ns)
  const failed = new WeakSet<StoredEntry>()
  let native: StoredEntry | undefined
  let dispose: (() => void) | undefined
  let component: ComponentType<VoiceProps> | undefined
  function reconcile() {
    const winner = slots.entriesOfSlot(activity)[0]
    if (native && winner?.component === component && slots.entries(activity).includes(native)) return
    // The slots service demotes a broken renderer. Leave the original in charge until it is replaced.
    if (native && winner === native && slots.entries(activity).some(e => e.component === component)) failed.add(native)
    dispose?.()
    dispose = undefined
    native = undefined
    const entry = slots.entriesOfSlot(activity)[0]
    if (!entry || failed.has(entry) || entry.locale !== 'voice-input' || entry.children || entry.store || typeof entry.component !== 'function'
      || (entry.options.priority ?? 0) !== 0 || slots.entries(activity).some(e => e.options.priority === -1)) return
    const actions = entry.inject?.()
    if (!actions || typeof actions.transcribe !== 'function' || typeof actions.createRecording !== 'function' || !actions.hooks) return
    const Native = entry.component as ComponentType<VoiceProps>
    native = entry
    component = function Recording(props: VoiceProps) {
      const scoped = useMemo(() => recordingActions(props.inputActions, props.transcribe, store),
        [props.sessionId, props.inputActions, props.transcribe])
      const { inputActions, onActiveChange } = props
      const activityChanged = useCallback((active: boolean) => {
        if (active) store.publish(inputActions)
        onActiveChange(active)
      }, [inputActions, onActiveChange])
      return <>
        <Native {...props} {...scoped} onActiveChange={activityChanged} />
        <DictationAction inputActions={inputActions} useInput={props.useInput} locked={props.locked} />
      </>
    }
    dispose = slots.register({ name: activity, priority: -1, locale: entry.locale as keyof LocaleNamespaceMap,
      inject: () => actions as Pick<VoiceProps, 'transcribe'> }, component)
  }
  function DictationAction({ inputActions, useInput, locked }: Pick<VoiceProps, 'inputActions' | 'useInput' | 'locked'>) {
    const notice = useSyncExternalStore(store.subscribe, () => store.read(inputActions))
    const revision = useInput(state => notice ? state.draftRev : undefined)
    useEffect(() => () => store.publish(inputActions), [inputActions])
    useEffect(() => {
      if (notice && notice.revision !== revision && store.read(inputActions) === notice
        && inputActions.captureInsertion().draftRev !== notice.revision) store.publish(inputActions)
    }, [inputActions, notice, revision])
    if (!notice || notice.revision !== revision) return null
    const warning = 'items' in notice
    const busy = !warning && !!notice.running
    const label = warning ? t('title') : t(busy ? 'busy' : notice.failed ? 'failed' : 'retry')
    const summary = warning ? notice.items.map(({ before, after }) => `${before || '∅'} → ${after || '∅'}`).join('\n') : ''
    const description = warning ? notice.items.map(({ before, after }) => `${t('before')} ${before || '∅'} · ${t('after')} ${after || '∅'}`).join('\n') : ''
    const Icon = warning ? ui?.IconWarningTriangleOutlineRegular : notice.failed ? ui?.IconRefreshOutlineRegular : ui?.IconSparkleRegular
    const StateDot = ui?.StateDot
    const Tooltip = ui?.Tooltip
    const Button = ui?.Button
    const hint = summary ? `${label}\n${summary}` : label
    const props = { 'aria-label': description ? `${label} · ${description}` : label, title: Tooltip ? undefined : hint,
      'aria-busy': busy, 'aria-disabled': busy || (!warning && locked), disabled: !warning && locked,
      onClick: warning || busy || locked ? undefined : () => { void store.retry(inputActions, notice) },
      onMouseDown: (event: React.MouseEvent) => event.preventDefault(), className: warning ? 'dr-voice-warning' : 'dr-voice-retry',
      style: { width: 28, height: 28, flexShrink: 0, padding: 0, marginInlineStart: 4,
        color: warning ? 'var(--dsw-alias-state-warn-primary)' : undefined } }
    const icon = busy ? StateDot ? <StateDot state="ongoing" size={16} /> : '…'
      : Icon ? <Icon size={18} /> : warning ? '⚠' : notice.failed ? '↻' : '✦'
    const trigger = Button ? <Button type="button" size="sm" {...props}>{icon}</Button>
      : <button type="button" {...props}>{icon}</button>
    return Tooltip ? <Tooltip key={revision} side="top" align="end" portal openOnClick={warning} maxWidth={360}
      label={hint}>{trigger}</Tooltip> : trigger
  }
  const stop = slots.subscribe(activity, reconcile)
  reconcile()
  return () => { stop(); dispose?.() }
}

export function registerDictationAction(ctx: Context, ui?: UI) {
  ctx.effect(() => ctx.locale.register(ns, labels))
  if (typeof ctx.slots.subscribe === 'function' && typeof ctx.slots.entries === 'function'
    && typeof ctx.slots.entriesOfSlot === 'function') ctx.slots.inject(activity, () => followVoice(ctx, ui))
}

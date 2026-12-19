import { useEffect, useMemo, useSyncExternalStore, type ComponentType } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type { LocaleNamespaceMap, PropsRuntime, StoredEntry } from '@deepseek-ai/dsh-client-ui-slots/client'
import { noticeStore, recordingActions } from '../lib/voice-insertion.js'
import type { UI } from './settings.js'

const ns = 'dsh-dictation-refine-warning'
const labels = {
  zh: { title: '核对口述变化', before: '原文', after: '润色后' },
  en: { title: 'Check dictation changes', before: 'Original', after: 'Refined' },
  ja: { title: '音声入力の変更を確認', before: '元の文', after: '編集後' },
  de: { title: 'Änderungen am Diktat prüfen', before: 'Original', after: 'Überarbeitet' },
  es: { title: 'Revisar cambios del dictado', before: 'Original', after: 'Revisado' },
  fr: { title: 'Vérifier les modifications de la dictée', before: 'Original', after: 'Révisé' },
  pt: { title: 'Conferir alterações no ditado', before: 'Original', after: 'Revisado' },
  ru: { title: 'Проверить изменения в диктовке', before: 'Исходный текст', after: 'После правки' },
}
declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap { [ns]: keyof typeof labels.en }
}

const activity = 'conversation.input.activity'
const right = 'conversation.input.right'
type Store = ReturnType<typeof noticeStore>
type VoiceProps = PropsRuntime<typeof activity> & { transcribe: Parameters<typeof recordingActions>[1] }

// DSH 0.3.0-rc.4, experimental voice-input/src/client/mount.ts. Delegate rendering, microphone
// access, cancellation, conflict recovery and locale to the registered component, without mutating it.
function followVoice(ctx: Context, store: Store) {
  const slots = ctx.slots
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
      return <Native {...props} {...scoped} />
    }
    dispose = slots.register({ name: activity, priority: -1, locale: entry.locale as keyof LocaleNamespaceMap,
      inject: () => actions as Pick<VoiceProps, 'transcribe'> }, component)
  }
  const stop = slots.subscribe(activity, reconcile)
  reconcile()
  return () => { stop(); dispose?.() }
}

export function registerWarning(ctx: Context, ui?: UI) {
  const store = noticeStore()
  ctx.effect(() => ctx.locale.register(ns, labels))
  if (typeof ctx.slots.subscribe === 'function' && typeof ctx.slots.entries === 'function'
    && typeof ctx.slots.entriesOfSlot === 'function') ctx.slots.inject(activity, () => followVoice(ctx, store))
  ctx.slots.inject(right, () => ctx.slots.register({ name: right, id: ns, order: 100, locale: ns },
    function Warning({ useInput, inputActions, t }) {
      const revision = useInput(state => state.draftRev)
      const notice = useSyncExternalStore(store.subscribe, () => store.read(inputActions))
      useEffect(() => {
        if (notice && notice.revision !== revision && store.read(inputActions) === notice
          && inputActions.captureInsertion().draftRev !== notice.revision) store.publish(inputActions)
      }, [inputActions, notice, revision])
      if (!notice || notice.revision !== revision) return null
      const summary = notice.items.map(({ before, after }) => `${before || '∅'} → ${after || '∅'}`).join('\n')
      const description = notice.items.map(({ before, after }) => `${t('before')} ${before || '∅'} · ${t('after')} ${after || '∅'}`).join('\n')
      const Icon = ui?.IconWarningTriangleOutlineRegular
      const Tooltip = ui?.Tooltip
      const Button = ui?.Button
      const props = { 'aria-label': `${t('title')} · ${description}`, title: Tooltip ? undefined : summary,
        onMouseDown: (event: React.MouseEvent) => event.preventDefault(), className: 'dr-voice-warning',
        style: { width: 28, height: 28, flexShrink: 0, padding: 0, color: 'var(--dsw-alias-state-warn-primary)' } }
      const icon = Icon ? <Icon size={18} /> : '⚠'
      const trigger = Button ? <Button type="button" size="sm" {...props}>{icon}</Button>
        : <button type="button" {...props}>{icon}</button>
      return Tooltip ? <Tooltip key={revision} side="top" align="end" portal openOnClick maxWidth={360}
        label={`${t('title')}\n${summary}`}>{trigger}</Tooltip> : trigger
    }))
}

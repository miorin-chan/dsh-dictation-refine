import * as React from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import { createPreview, draftNamespace, recentTopic, replaceDraft, reviseDraft, type Review } from '../lib/draft.js'
import { refreshGlossary, useGlossary, verifyGlossary } from '../lib/glossary-client.js'
import { passagePlan, sessionChoice } from '../lib/local-review.js'
import { reviewed, type noticeStore } from '../lib/voice-insertion.js'
import type { UI } from './settings.js'

type Store = ReturnType<typeof noticeStore>
type Props = Pick<PropsRuntime<'conversation.input.right'>, 'useInput' | 'useChat' | 'inputActions' | 'sessionId' | 'useWorkspaces'> & { locked?: boolean }

export function createReviewControl(ctx: Context, ui: UI, store: Store) {
  const { Button, Menu, Tooltip, IconSparkleRegular, IconEditOutlineRegular, IconWarningTriangleOutlineRegular } = ui
  const Preview = createPreview(ctx, React, ui)
  return function ReviewControl({ inputActions, useInput, useChat, sessionId, useWorkspaces, locked }: Props) {
    const t = ctx.locale.bind(draftNamespace)
    const state = useInput(value => value)
    const { draftRev: rev } = state
    const notice = React.useSyncExternalStore(store.subscribe, () => store.read(inputActions))
    const passage = notice && 'showing' in notice && notice.revision === rev ? notice : undefined
    const text = passage?.refined ?? state.draft
    const topic = useChat(recentTopic)
    const scope = useGlossary(React, sessionId, useWorkspaces)
    React.useLayoutEffect(() => store.bind(inputActions, { topic, scope }), [inputActions, scope, topic])
    const [review, setReview] = React.useState<Review>()
    const [menu, setMenu] = React.useState<Review>()
    const [checking, setChecking] = React.useState(false)
    const [failed, setFailed] = React.useState<number>()
    const plain = state.phase === 'plain' && !state.occurrences.length && !state.attachmentIds?.length
    const eligible = plain && !!text && !locked && (!notice || (passage?.showing === 'refined' && !reviewed(passage)))
    const active = React.useMemo(() => ({ current: false }), [eligible, notice, rev, topic, scope])
    React.useLayoutEffect(() => {
      active.current = eligible
      return () => { active.current = false }
    }, [active, eligible])
    const plan = React.useMemo(() => eligible ? passagePlan(passage?.original ?? text, text, topic, scope?.index) : undefined,
      [eligible, passage, text, topic, scope])
    const open = !!review && !!plan && review.rev === rev && review.draft === text && review.topic === topic
    const expanded = !!menu && menu.rev === rev && menu.draft === text && menu.scope === scope && menu.topic === topic && !!plan
    React.useEffect(() => {
      if (review && !open) setReview(undefined)
      if (menu && !expanded) setMenu(undefined)
    }, [open, expanded, review, menu])
    function composer() {
      // Host and Client both declare `sessions` in the shared Cordis type map.
      const sessions = ctx.get('sessions')
      if (!sessions || !('scope' in sessions) || typeof sessions.scope !== 'function') return
      const session: Context | undefined = sessions.scope(sessionId)
      return session?.get('conversation')?.input.for(session)
    }
    function failure() {
      if (!active.current || store.read(inputActions) !== notice) return
      try {
        const input = composer()
        if (input) return input.notify('error', t('glossaryStale'))
      } catch { /* Fall back to a local notice when the composer is no longer available. */ }
      setFailed(rev)
    }
    if (!plan) return null
    if (failed === rev && !open) {
      const label = t('glossaryStale')
      const warning = <Button type="button" size="sm" aria-label={label} title={label} onBlur={() => setFailed(undefined)}
        style={{ width: 28, height: 28, padding: 0, marginInlineStart: 4, color: 'var(--dsw-alias-state-error-primary)' }}>
        {IconWarningTriangleOutlineRegular ? <IconWarningTriangleOutlineRegular size={18} /> : '!'}
      </Button>
      return Tooltip ? <Tooltip portal side="top" align="end" openOnClick label={label}>{warning}</Tooltip> : warning
    }
    if (!plan.choices.length && !plan.terms.length && !open) return null
    const local = !passage
    const choice = sessionChoice(plan)
    const quick = !local && choice && plan.choices.length === 1 && !plan.terms.length && Menu
    const label = local ? t('draft') : t('suggestions')
    const hint = checking ? t('checking') : quick ? `${label} · 绘画 → 会话` : label
    const snapshot = { ...plan, rev, scope }

    function apply(result: string) {
      if (!active.current || store.read(inputActions) !== notice) return false
      if (passage) {
        if (!store.apply(inputActions, passage, result)) return false
      } else {
        if (!replaceDraft(inputActions, state, result)) return false
        const applied = { original: text, refined: result, start: 0, end: result.length, reviewed: true,
          revision: inputActions.captureInsertion().draftRev, showing: 'refined' as const, warning: false }
        store.publish(inputActions, applied)
      }
      setReview(undefined)
      return true
    }
    async function select(id: string) {
      setMenu(undefined)
      if (!expanded || !active.current || checking || !choice || !scope) return
      // A selection removes or disables the anchor. Return focus immediately,
      // never after the asynchronous glossary check when the user may have moved on.
      try { composer()?.focus() } catch { /* The native control may have unmounted. */ }
      if (id === 'keep') { store.keep(inputActions, passage); return }
      if (id !== 'adopt') return
      setChecking(true)
      try {
        await verifyGlossary(scope)
        if (!apply(reviseDraft(text, [choice]))) failure()
      } catch {
        failure()
        refreshGlossary()
      } finally { setChecking(false) }
    }
    const Icon = IconSparkleRegular || IconEditOutlineRegular
    const trigger = <Button type="button" size="sm" aria-label={hint} title={quick ? hint : undefined}
      aria-haspopup={quick ? 'menu' : 'dialog'} aria-expanded={quick ? expanded : !!open} aria-busy={checking}
      disabled={checking} onMouseDown={event => event.preventDefault()}
      onClick={() => quick ? setMenu(expanded ? undefined : snapshot) : setReview(snapshot)}
      style={{ height: 28, minWidth: 28, flexShrink: 0, padding: quick ? '0 5px' : 0, marginInlineStart: 4 }}>
      {checking ? '…' : quick ? '会话？' : <Icon size={18} />}
    </Button>
    return <>
      {quick ? <Menu portal align="end" autoFocus open={expanded} anchor={trigger} onClose={() => setMenu(undefined)}
        items={[{ id: 'keep', label: t('keep') }, { id: 'adopt', label: t('adopt') }]} onSelect={select} />
        : Tooltip ? <Tooltip portal side="top" align="end" label={hint}>{trigger}</Tooltip> : trigger}
      {open && <Preview review={review} stale={review.scope !== scope} apply={apply}
        {...(passage && { keep: () => store.keep(inputActions, passage) })} cancel={() => setReview(undefined)} t={t} />}
    </>
  }
}

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type { TurnNavigationItem } from '@deepseek-ai/dsh-client-ui-chat/client'
import type { InputActions, InputState } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import { cleanHesitations, joinInitials, canReviewTranscript } from './cleanup.js'
import { applyCorrections, corrections, tidyPunctuation } from './corrections.js'
import type { Correction, TranscriptEdit } from './corrections.js'
import { refreshGlossary, useGlossary, verifyGlossary } from './glossary-client.js'
import type { GlossaryScope } from './glossary-client.js'
import type { CompiledTerms, TermMatch } from './glossary.js'

const draftNamespace = 'dsh-dictation-refine-draft'
const mainLabels = {
  zh: { review: '整理口述', undo: '撤销整理', apply: '应用到草稿', cancel: '取消', cleanup: '去掉停顿和重复起头', repair: '只保留改口后的说法', session: '根据草稿', recent: '参考最近提问', stale: '草稿已变化，请重新检查。' },
  en: { review: 'Refine dictation', undo: 'Undo cleanup', apply: 'Apply to draft', cancel: 'Cancel', cleanup: 'Remove hesitations and false starts', repair: 'Check correction', session: 'Draft context', recent: 'Recent prompts', stale: 'The draft changed. Refine it again.' },
  ja: { review: '口述を整理', undo: '整理を取り消す', apply: '下書きに適用', cancel: 'キャンセル', cleanup: 'つなぎ言葉や重複を削除', repair: '言い直しを確認', session: '下書きの文脈', recent: '最近の質問', stale: '下書きが変更されました。もう一度整理してください。' },
  de: { review: 'Diktat verfeinern', undo: 'Änderung zurücknehmen', apply: 'Übernehmen', cancel: 'Abbrechen', cleanup: 'Füllwörter und Wiederholungen entfernen', repair: 'Korrektur prüfen', session: 'Entwurf', recent: 'Letzte Fragen', stale: 'Der Entwurf hat sich geändert. Bitte erneut verfeinern.' },
  es: { review: 'Refinar dictado', undo: 'Deshacer cambios', apply: 'Aplicar al borrador', cancel: 'Cancelar', cleanup: 'Quitar muletillas y repeticiones', repair: 'Verificar corrección', session: 'Borrador', recent: 'Preguntas recientes', stale: 'El borrador ha cambiado. Vuelve a refinarlo.' },
  fr: { review: 'Affiner la dictée', undo: 'Annuler les corrections', apply: 'Appliquer au brouillon', cancel: 'Annuler', cleanup: 'Retirer les hésitations et répétitions', repair: 'Correction à vérifier', session: 'Brouillon', recent: 'Questions récentes', stale: 'Le brouillon a changé. Affinez-le à nouveau.' },
  pt: { review: 'Refinar ditado', undo: 'Desfazer ajustes', apply: 'Aplicar ao rascunho', cancel: 'Cancelar', cleanup: 'Remover hesitações e repetições', repair: 'Verificar correção', session: 'Rascunho', recent: 'Perguntas recentes', stale: 'O rascunho mudou. Refine novamente.' },
  ru: { review: 'Улучшить диктовку', undo: 'Отменить правку', apply: 'Применить', cancel: 'Отмена', cleanup: 'Убрать паузы и повторы', repair: 'Проверьте исправление', session: 'Черновик', recent: 'Недавние вопросы', stale: 'Черновик изменился. Улучшите его ещё раз.' },
}

const previewLabels = {
  zh: ['原稿', '应用后', '整理多余标点', '去掉缩写字母间的空格'],
  en: ['Original', 'After editing', 'Tidy extra punctuation', 'Join spaced initials'],
  ja: ['元の文', '変更後', '余分な句読点を整理', '略語の空白を削除'],
  de: ['Original', 'Nach der Änderung', 'Überflüssige Satzzeichen entfernen', 'Abkürzungen zusammenziehen'],
  fr: ['Original', 'Après modification', 'Retirer la ponctuation superflue', 'Regrouper les lettres des sigles'],
  es: ['Original', 'Resultado', 'Quitar puntuación sobrante', 'Unir las letras de las siglas'],
  pt: ['Original', 'Resultado', 'Remover pontuação em excesso', 'Juntar as letras das siglas'],
  ru: ['Исходный текст', 'Результат', 'Убрать лишние знаки препинания', 'Убрать пробелы в сокращениях'],
}

const termLabels = {
  zh: ['基础词库', '个人全局', '当前工作区', '词表已变化或暂时不可用，请重新检查。', '第 {n} 处'],
  en: ['Built-in', 'Personal', 'This workspace', 'Glossary changed or unavailable. Check again.', 'Occurrence {n}'],
  ja: ['基本用語集', '個人共通', 'このワークスペース', '用語集が変更されたか利用できません。もう一度確認してください。', '{n} 件目'],
  de: ['Basis', 'Persönlich', 'Dieser Arbeitsbereich', 'Glossar geändert oder nicht verfügbar. Erneut prüfen.', 'Fundstelle {n}'],
  fr: ['Intégré', 'Personnel', 'Cet espace', 'Glossaire modifié ou indisponible. Vérifiez à nouveau.', 'Occurrence {n}'],
  es: ['Base', 'Personal', 'Este espacio', 'El glosario cambió o no está disponible. Vuelve a revisar.', 'Aparición {n}'],
  pt: ['Base', 'Pessoal', 'Este espaço', 'O glossário mudou ou está indisponível. Revise novamente.', 'Ocorrência {n}'],
  ru: ['Базовый', 'Личный', 'Эта рабочая область', 'Словарь изменён или недоступен. Проверьте ещё раз.', 'Вхождение {n}'],
}
const checkingLabels = {
  zh: '正在核对词表…', en: 'Checking the glossary…', ja: '用語集を確認中…', de: 'Glossar wird geprüft…',
  es: 'Comprobando el glosario…', fr: 'Vérification du glossaire…', pt: 'Verificando o glossário…', ru: 'Проверка словаря…',
}

function labels(lang: keyof typeof mainLabels) {
  const [before, after, punctuation, initials] = previewLabels[lang]
  const [base, global, workspace, glossaryStale, occurrence] = termLabels[lang]
  return { ...mainLabels[lang], before, after, punctuation, initials, base, global, workspace, glossaryStale, occurrence,
    checking: checkingLabels[lang] }
}

const draftLabels = {
  zh: labels('zh'), en: labels('en'), ja: labels('ja'), de: labels('de'),
  es: labels('es'), fr: labels('fr'), pt: labels('pt'), ru: labels('ru'),
}

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap {
    [draftNamespace]: keyof typeof draftLabels.en
  }
}

type Topic = 'art' | 'chat' | ''
type Choice = 'cleanup' | 'initials' | 'punctuation' | 'session' | 'recent' | Correction['id']

interface RevisionTrace {
  edit(change: TranscriptEdit): void
  prune(before: string, after: string): void
}

interface ReviewPlan {
  draft: string
  topic: Topic
  choices: Choice[]
  terms: TermMatch[]
  index?: CompiledTerms
}

interface ReviewTerm extends TermMatch {
  /** UTF-16 offset in the original draft, stable across changes to other suggestions. */
  id: number
}

const artTerms = /幅|画布|画笔|绘图|绘制|美术|作者|作品|构图|图层|画家|画作|插画|水彩|素描|临摹|涂鸦|艺术|\bAI\s*绘画|绘画(?:课|工具|软件|风格|板|技|教程|创作|功能|模式)|\b(?:drawing|painting|canvas)\b/iu
const sessionTerms = /聊天|对话|会话|侧边栏|消息|输入框|上下文|历史记录|草稿|\bsessions?(?:id)?\b/iu

/** Select just a topic from the loaded navigation previews of this session. Never read tool output. */
export function recentTopic(chat: { navigation?: { items(): readonly Pick<TurnNavigationItem, 'prompt'>[] } }): Topic {
  const prompts = chat.navigation?.items().slice(-3).map(item => item.prompt.slice(0, 240)).join('\n') ?? ''
  if (artTerms.test(prompts) || prompts.includes('绘画')) return 'art'
  return sessionTerms.test(prompts) ? 'chat' : ''
}

const isRepair = (choice: Choice): choice is Correction['id'] => choice === 'repair' || choice.startsWith('repair:')

/** Return independent, user-selectable suggestions. Context alone never selects a homophone. */
export function draftSuggestions(text: string, topic: Topic = ''): Choice[] {
  if (!canReviewTranscript(text)) return []
  const choices: Choice[] = []
  const clean = cleanHesitations(text)
  if (clean !== text) choices.push('cleanup')
  if (joinInitials(clean) !== clean) choices.push('initials')
  if (tidyPunctuation(clean) !== clean) choices.push('punctuation')
  for (const fix of corrections(clean)) choices.push(fix.id)
  if (text.includes('绘画') && text.indexOf('绘画') === text.lastIndexOf('绘画') && !artTerms.test(text) && topic !== 'art') {
    if (sessionTerms.test(text)) choices.push('session')
    else if (topic === 'chat' && /标题|列表|置顶|归档|重命名|恢复|关闭|删除|新建|上一段|上一次/u.test(text)) choices.push('recent')
  }
  return choices
}

export function initialChoices(choices: readonly Choice[]): Choice[] {
  return choices.filter(choice => choice === 'cleanup' || choice === 'initials')
}

// Never transfer consent to a different replacement when toggling cleanup.
export function toggleSuggestion(draft: string, included: readonly Choice[], choice: Choice, checked: boolean): Choice[] {
  const next = checked ? [...included, choice] : included.filter(item => item !== choice)
  if (choice !== 'cleanup') return next
  const plain = corrections(draft), clean = corrections(cleanHesitations(draft))
  return next.filter(id => !isRepair(id) || clean.some(a => a.id === id &&
    plain.some(b => b.id === id && a.from === b.from && a.to === b.to)))
}

export function reviseDraft(text: string, choices: readonly Choice[], trace?: RevisionTrace): string {
  if (!canReviewTranscript(text)) return text
  const prune = (transform: (text: string) => string) => {
    const next = transform(text)
    if (next !== text) trace?.prune(text, next)
    text = next
  }
  if (choices.includes('cleanup')) prune(cleanHesitations)
  if (choices.some(isRepair)) text = applyCorrections(text, choices, trace?.edit)
  if (choices.includes('punctuation')) prune(tidyPunctuation)
  if (choices.includes('session') || choices.includes('recent')) {
    const start = text.indexOf('绘画')
    if (start >= 0) trace?.edit({ start, end: start + 2, text: '会话' })
    text = text.replace('绘画', '会话')
  }
  // Joining letters can reveal a different correction. Leave it for the next review.
  if (choices.includes('initials')) prune(joinInitials)
  return text
}

// Only exempt literal product names and joined Chinese nouns in the glossary.
// A space after a command name still invokes the ordinary command guard.
function reviewable(text: string): boolean {
  return typeof text === 'string' && text.length <= 4096 && canReviewTranscript(text.replace(
    /(?<![\w.-])(?:node\.js|c#|git提交|git版本控制|docker镜像|python脚本|python语言|ssh公钥|ssh私钥)(?![\w.-])/giu, 'term'))
}

export function reviewPlan(draft: string, topic: Topic = '', index?: CompiledTerms): ReviewPlan {
  let choices = draftSuggestions(draft, topic)
  const homophone = choices.includes('session') || choices.includes('recent')
  const at = draft.indexOf('绘画')
  let protectedWord = false
  const matches = index && reviewable(draft) ? index.match(draft, (start, end) => {
    if (start < at + 2 && end > at) protectedWord = true
  }) : []
  // Until the glossary is resolved we cannot know if this spelling is protected.
  if (homophone && (!index || index.has('绘画') || protectedWord)) {
    choices = choices.filter(id => id !== 'session' && id !== 'recent')
  }
  const chatContext = !artTerms.test(draft) && topic !== 'art' && (homophone || sessionTerms.test(draft))
  const terms = matches.filter(item => item.from !== '绘画' || item.to !== '会话' || chatContext)
  return { draft, topic, choices, terms, index }
}

// Carry original UTF-16 offsets through the ordinary suggestions. Inserted or
// ambiguously retained characters have no original offset. A removed word's
// checkbox must never transfer to another occurrence, even of the same word.
export function reviewResult(plan: ReviewPlan, included: readonly Choice[]): { revised: string, terms: ReviewTerm[] } {
  const { draft, terms, index } = plan
  if (!terms.length || !index) return { revised: reviseDraft(draft, included), terms: [] }
  let origin = Array.from({ length: draft.length }, (_, i) => i)
  const revised = reviseDraft(draft, included, {
    edit({ start, end, text }) {
      origin.splice(start, end - start, ...Array<number>(text.length).fill(-1))
    },
    prune(before, after) {
      // A pause between tabs may leave one space. Treat horizontal whitespace
      // alike while aligning, then require exact text in the original span.
      before = before.replace(/\t/g, ' ')
      after = after.replace(/\t/g, ' ')
      const kept: number[] = []
      let left = 0, right = before.length - 1
      for (let i = 0; i < after.length; i++) {
        while (left < before.length && before[left] !== after[i]) left++
        kept[i] = left++
      }
      for (let i = after.length - 1; i >= 0; i--) {
        while (right >= 0 && before[right] !== after[i]) right--
        kept[i] = kept[i] === right ? origin[right] : -1
        right--
      }
      origin = kept
    },
  })
  const original = new Map(terms.map(item => [item.start, item]))
  const candidates = revised === draft ? terms : index.match(revised)
  const visible: ReviewTerm[] = []
  for (const item of candidates) {
    const id = origin[item.start], prior = original.get(id)
    if (prior && prior.from === item.from && prior.to === item.to
      && origin.slice(item.start, item.end).every((offset, i) => offset === id + i)) visible.push({ ...item, id })
  }
  return { revised, terms: visible }
}

export function applyTerms(text: string, terms: readonly ReviewTerm[], checked: readonly number[]): string {
  const ids = new Set(checked)
  for (let i = terms.length - 1; i >= 0; i--) {
    const item = terms[i]
    if (ids.has(item.id) && text.slice(item.start, item.end) === item.from) {
      text = text.slice(0, item.start) + item.to + text.slice(item.end)
    }
  }
  return text
}

type DraftActions = Pick<InputActions, 'captureInsertion' | 'insertText'>
type DraftState = Pick<InputState, 'draft' | 'draftRev' | 'phase' | 'occurrences'> & Partial<Pick<InputState, 'attachmentIds'>>

/** insertText is one native undo step. The editor also checks this revision at write time. */
export function replaceDraft(actions: DraftActions, state: DraftState, result: string, restoring = false): boolean {
  if (state.phase !== 'plain' || state.occurrences.length || state.attachmentIds?.length || !result.trim() || result === state.draft) return false
  if ((!restoring && !reviewable(state.draft)) || actions.captureInsertion().draftRev !== state.draftRev) return false
  return actions.insertText(result, { start: 0, end: state.draft.length, draftRev: state.draftRev })
}

const draftCss = `
.dr-review[role=dialog]{width:min(480px,100%);max-height:100%}
.dr-review .dr-review-content{min-height:0;overflow:auto;overflow-wrap:anywhere}
.dr-review small{color:var(--dsw-alias-label-secondary);font-size:12px;line-height:18px}
.dr-review p{margin:4px 0 0;white-space:pre-wrap;max-height:19dvh;overflow:auto;font-size:14px;line-height:22px}
.dr-review .dr-choices{display:grid;gap:10px;margin:16px 0}
.dr-review .dr-choice{min-width:0;display:grid;gap:2px}
.dr-review .dr-choice small{padding-inline-start:22px;white-space:pre-wrap}
.dr-review .dr-review-actions{display:flex;gap:8px;align-items:center;justify-content:flex-end;flex-wrap:wrap}
.dr-review .dr-review-actions button{height:auto;min-height:36px;max-width:100%;white-space:normal}
.dr-review [role=alert]{color:var(--dsw-alias-state-error-primary)}
`

type DraftUI = Pick<typeof import('@deepseek-ai/dsh-client-ui-primitives'),
  'Button' | 'Checkbox' | 'Modal' | 'IconEditOutlineRegular'>
type DraftProps = PropsRuntime<'conversation.composer.dock'> & PropsLocale<typeof draftNamespace>

interface Review extends ReviewPlan {
  rev: number
  scope?: GlossaryScope
}

interface Undo {
  before: string
  after: string
  rev: number
  failed?: boolean
}

interface PreviewProps extends PropsLocale<typeof draftNamespace> {
  review: Review
  stale: boolean
  apply(result: string): boolean
  cancel(): void
}

export function registerDraft(ctx: Context, React: typeof import('react'), ui: DraftUI): void {
  const { createElement: h, useEffect, useId, useState } = React
  const { Button, Checkbox, Modal, IconEditOutlineRegular } = ui
  const name = 'conversation.composer.dock'
  function Preview({ review, stale, apply, cancel, t }: PreviewProps) {
    const [included, setIncluded] = useState(() => initialChoices(review.choices))
    const { revised, terms } = React.useMemo(() => reviewResult(review, included), [review, included])
    const [checked, setChecked] = useState(() => terms
      .filter(item => item.preselect).map(item => item.id))
    const [failed, setFailed] = useState<'stale' | 'glossaryStale'>()
    const [busy, setBusy] = useState(false)
    const active = React.useRef(false)
    React.useLayoutEffect(() => {
      active.current = !stale
      return () => { active.current = false }
    }, [stale])
    const close = () => {
      active.current = false
      cancel()
    }
    const beforeId = useId()
    const afterId = useId()
    const base = included.includes('cleanup') ? cleanHesitations(review.draft) : review.draft
    const fixes = corrections(base)
    const result = applyTerms(revised, terms, checked)
    const error = stale ? 'glossaryStale' : failed
    async function submit() {
      if (busy || stale || !active.current) return
      setBusy(true)
      try {
        if (review.scope && (terms.some(item => checked.includes(item.id)) || included.includes('session') || included.includes('recent'))) {
          await verifyGlossary(review.scope)
        }
        if (active.current && !apply(result)) setFailed('stale')
      } catch {
        if (active.current) {
          setFailed('glossaryStale')
          refreshGlossary()
        }
      } finally {
        if (active.current) setBusy(false)
      }
    }
    function toggle(choice: Choice, next: boolean) {
      const ids = toggleSuggestion(review.draft, included, choice, next)
      const kept = new Set(reviewResult(review, ids).terms.map(item => item.id))
      setChecked(previous => previous.filter(id => kept.has(id)))
      setIncluded(ids)
    }
    const counts = new Map<string, number>(), seen = new Map<string, number>()
    for (const { from } of terms) counts.set(from, (counts.get(from) ?? 0) + 1)
    function termOption(item: ReviewTerm, index: number) {
      const { id, from, to, source } = item
      const repeated = (counts.get(from) ?? 0) > 1
      const n = (seen.get(from) ?? 0) + 1
      seen.set(from, n)
      const position = repeated ? t('occurrence', { n }) : ''
      const label = [`${from} → ${to}`, t(source), position].filter(Boolean).join(' · ')
      const end = id + from.length
      return h('div', { key: id, className: 'dr-choice' },
        h(Checkbox, { checked: checked.includes(id), label, disabled: busy || stale, modalAutofocus: !review.choices.length && !index,
          onChange: next => setChecked(ids => next ? [...ids, id] : ids.filter(i => i !== id)) }),
        repeated && h('small', null, review.draft.slice(Math.max(0, id - 12), id), h('b', null, from), review.draft.slice(end, end + 12)))
    }
    function option(choice: Choice, index: number) {
      let label: string
      if (isRepair(choice)) {
        const fix = fixes.find(item => item.id === choice)
        if (!fix) return null
        label = `${t('repair')} · ${fix.from} → ${fix.to}`
      } else {
        label = choice === 'session' || choice === 'recent' ? `${t(choice)} · 绘画 → 会话` : t(choice)
      }
      return h(Checkbox, {
        key: choice, modalAutofocus: index === 0, checked: included.includes(choice), label,
        disabled: busy || stale, onChange: next => toggle(choice, next),
      })
    }
    return h(Modal, {
      open: true, title: t('review'), closeLabel: t('cancel'), onClose: close,
      className: 'dr-review', contentClassName: 'dr-review-content',
      footer: h('div', { className: 'dr-review-actions' },
        busy && !stale && h('small', { role: 'status' }, t('checking')),
        h(Button, { variant: 'outline', onClick: close }, t('cancel')),
        h(Button, { variant: 'primary', disabled: !!error || busy || result === review.draft,
          onClick: submit }, t('apply'))),
    },
      h('style', null, draftCss),
      h('small', { id: beforeId }, t('before')),
      h('p', { tabIndex: 0, role: 'region', 'aria-labelledby': beforeId }, review.draft),
      h('div', { className: 'dr-choices' }, review.choices.map(option), terms.map(termOption)),
      h('small', { id: afterId }, t('after')),
      h('p', { tabIndex: 0, role: 'region', 'aria-labelledby': afterId, 'aria-live': 'polite' }, result),
      error && h('div', { role: 'alert' }, t(error)))
  }

  function Draft({ useInput, useChat, inputActions, sessionId, useWorkspaces, t }: DraftProps) {
    const state = useInput(value => value)
    const { draft, draftRev } = state
    const topic = useChat(chat => draft.includes('绘画') ? recentTopic(chat) : '')
    const scope = useGlossary(React, sessionId, useWorkspaces)
    const [review, setReview] = useState<Review>()
    const [undo, setUndo] = useState<Undo>()
    const eligible = state.phase === 'plain' && !state.occurrences.length && !state.attachmentIds?.length && !!draft
    const restore = eligible && undo && undo.rev === draftRev && undo.after === draft
    const open = eligible && review && review.rev === draftRev && review.draft === draft && review.topic === topic
    useEffect(() => {
      if (review && !open) setReview(undefined)
      if (undo && !restore) setUndo(undefined)
    }, [review, undo, open, restore])
    if (!eligible) return null
    const plan = reviewPlan(draft, topic, scope?.index)
    const suggested = plan.choices.length || plan.terms.length
    if (!restore && !suggested && !open) return null
    const revert = () => {
      if (!undo) return
      if (replaceDraft(inputActions, state, undo.before, true)) setUndo(undefined)
      else setUndo({ ...undo, failed: true })
    }
    const apply = (result: string) => {
      if (!replaceDraft(inputActions, state, result)) return false
      setUndo({ before: draft, after: result, rev: inputActions.captureInsertion().draftRev })
      setReview(undefined)
      return true
    }
    return h(React.Fragment, null,
      suggested > 0 && h(Button, { size: 'sm', variant: 'ghost', 'aria-haspopup': 'dialog',
        onClick: () => setReview({ ...plan, rev: draftRev, scope }),
        icon: h(IconEditOutlineRegular, { size: 14 }) }, t('review')),
      restore && h(Button, { size: 'sm', variant: 'ghost', onClick: revert }, t('undo')),
      restore && undo.failed && h('span', { role: 'alert' }, t('stale')),
      open && h(Preview, { review, stale: review.scope !== scope, apply, cancel: () => setReview(undefined), t }))
  }
  ctx.effect(() => ctx.locale.register(draftNamespace, draftLabels))
  ctx.slots.inject(name, () => ctx.slots.register({ name, id: draftNamespace, order: 25, locale: draftNamespace },
    props => h(Draft, { ...props, key: props.sessionId })))
}

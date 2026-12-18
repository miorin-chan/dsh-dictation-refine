import * as React from 'react'
import type * as Primitives from '@deepseek-ai/dsh-client-ui-primitives'
import type { Translate } from '@deepseek-ai/dsh-client-ui-slots/client'
import { KnobRow, KnobsPanel, KNOBS_DANGER_CLASS, KNOBS_PREVIEW_CLASS } from '@miorin/dsh-plugin-knobs-ui'
import {
  TERM_LENGTH, TERM_LIMIT, TERM_WORDS, cycleKeys, termKey, termMatches, validateTerms, type EffectiveRule, type Rule,
} from './glossary.js'
import { glossaryRequest, type GlossaryCatalog, type ManagerRequest } from './glossary-client.js'
import type { GlossaryLabel } from './glossary-labels.js'

type GlossaryUi = Pick<typeof Primitives, 'Button' | 'Modal' | 'Menu' | 'IconChevronDownOutlineRegular' | 'Input' | 'Switch' | 'Tag'>
  & Partial<Pick<typeof Primitives, 'isMobileDevice'>>
type Label = GlossaryLabel | 'cancel' | 'remove' | 'loading'
type PanelProps = { t: Translate<Label> }
type Row = ({ own: Rule, parent?: EffectiveRule } | { own?: never, parent: EffectiveRule }) & { inactive?: boolean }
type Edit = { key?: string, from: string, to: string, remove?: false } | { key: string, remove: true }
type RequestState = { controller: AbortController, writing: boolean }

const styles = `
.dr-gloss[role=dialog]{width:min(620px,100%);max-height:100%}
.dr-gloss-edit[role=dialog]{width:min(440px,100%);max-height:100%}
.dr-gloss-body{min-height:0;overflow:auto;overflow-wrap:anywhere}
.dr-gloss .knobs-control,.dr-gloss-bar,.dr-gloss-actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.dr-gloss-actions{justify-content:flex-end}
.dr-gloss .knobs-control button:not([role=switch]),.dr-gloss-bar button{max-width:100%;min-height:28px;height:auto}
.dr-gloss-edit .dr-gloss-actions button{max-width:100%;min-height:36px;height:auto}
.dr-gloss-bar{padding:10px 0;justify-content:space-between}
.dr-gloss-bar .dr-gloss-search{flex:1 1 150px;min-width:0}
.dr-gloss .dr-gloss-scope{max-width:100%;min-width:0}
.dr-gloss-scope span{max-width:240px;overflow:hidden;white-space:nowrap;text-overflow:ellipsis}
.dr-gloss-option,.dr-gloss-option small{display:block;white-space:normal;overflow-wrap:anywhere}
.dr-gloss-option small{font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary)}
.dr-gloss-rows{max-height:min(40dvh,360px);overflow:auto;overflow-wrap:anywhere;padding:2px 4px;margin:0 -4px}
.dr-gloss-rows .knobs-title,.dr-gloss-rows .knobs-desc{white-space:pre-wrap}
.dr-gloss-edit form,.dr-gloss-edit label{display:grid;min-width:0;gap:6px;font-size:13.5px;line-height:20px}
.dr-gloss-edit form{gap:14px}
.dr-gloss-edit label>span:has(input[aria-invalid=true]){border-color:var(--dsw-alias-state-error-primary)}
.dr-gloss-edit input:read-only{color:var(--dsw-alias-label-secondary)}
.dr-gloss-edit small,.dr-gloss-feedback{font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary)}
.dr-gloss-feedback{display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:6px 0}
.dr-gloss-feedback[role=alert]{color:var(--dsw-alias-state-error-primary)}
.dr-gloss-feedback progress{width:120px;max-width:100%;accent-color:var(--dsw-alias-brand-primary)}
.dr-gloss-edit .dr-gloss-remove{--dsw-alias-button-primary-fill:var(--dsw-alias-state-error-primary);--dsw-alias-button-primary-hover:color-mix(in srgb,var(--dsw-alias-state-error-primary) 90%,var(--dsw-alias-label-primary))}
`

// Show each input once, with its inherited value beside any local change.
export function glossaryRows({ rules, inherited }: { rules: readonly Rule[], inherited: readonly EffectiveRule[] }) {
  const rows = new Map<string, Row>(rules.map(own => [termKey(own.from), { own }]))
  for (const source of ['global', 'base']) {
    for (const parent of inherited) {
      if (parent.source !== source) continue
      const key = termKey(parent.from)
      rows.set(key, { ...rows.get(key), parent })
    }
  }
  const cycles = cycleKeys(Array.from(rows.values(), row => row.own ? row.own : row.parent))
  for (const key of cycles) {
    const row = rows.get(key)
    if (row) row.inactive = true
  }
  return rows
}

export function glossaryPage(rows: ReadonlyMap<string, Row>, query: string, page: number) {
  const size = 25, needle = termKey(query)
  const matches = [...rows].filter(([, { own, parent }]) => termMatches(own, needle) || termMatches(parent, needle))
  const count = matches.length, last = Math.max(0, Math.ceil(count / size) - 1)
  const index = Math.min(page, last), start = index * size
  return { items: matches.slice(start, start + size), index, start, last, count }
}

// Only replace the explicit edit target. Adding a second local key must fail validation.
export function changeGlossaryRule(rules: readonly Rule[], key: string | undefined, entry: Rule | null) {
  const rest = rules.filter(rule => termKey(rule.from) !== key)
  if (!entry) return validateTerms(rest)
  const { from, to } = entry
  return validateTerms([{ from: from.trim() || to, to }, ...rest])
}

const errors = {
  invalid: 'glossInvalid', duplicate: 'glossDuplicate', limit: 'glossLimit', cycle: 'glossCycle',
  changed: 'glossChanged', denied: 'glossDenied', update: 'glossUpdateFailed', unavailable: 'glossUnavailable',
} as const satisfies Record<string, GlossaryLabel>

function hasErrorCode(error: unknown): error is { code: keyof typeof errors } {
  return typeof error === 'object' && error !== null && 'code' in error
    && typeof error.code === 'string' && Object.hasOwn(errors, error.code)
}

export function createGlossaryPanel(ui: GlossaryUi) {
  const { createElement: h, Fragment, useState, useEffect, useMemo, useRef, useId } = React
  const { Button, Modal, Menu, IconChevronDownOutlineRegular, Input, Switch, Tag } = ui

  function Manager({ t, close }: PanelProps & { close: () => void }) {
    const [catalog, setCatalog] = useState<GlossaryCatalog>()
    const [scope, setScope] = useState<string | null>(null)
    const [menu, setMenu] = useState(false)
    const [query, setQuery] = useState('')
    const [page, setPage] = useState(0)
    const [edit, setEdit] = useState<Edit>()
    const [pending, setPending] = useState<ManagerRequest['action'] | undefined>('list')
    const [error, setError] = useState<keyof typeof errors>()
    const [notice, setNotice] = useState<'glossCurrent' | 'glossUpdated' | 'glossSaved'>()
    const current = useRef<RequestState | undefined>(undefined)
    const formId = useId()
    const data = catalog?.workspaceId === scope ? catalog : undefined
    const rows = useMemo(() => data && glossaryRows(data), [data])
    const result = useMemo(() => rows && glossaryPage(rows, query, page), [rows, query, page])
    const writing = !!pending && pending !== 'list'
    const reload = error && (!data || ['changed', 'denied', 'unavailable'].includes(error))
    const locked = !!pending || !!reload

    async function request(body: ManagerRequest) {
      // A new scope can supersede a read, never a write. Ignore even late successful reads.
      if (current.current?.writing) return
      current.current?.controller.abort()
      const controller = new AbortController()
      current.current = { controller, writing: body.action !== 'list' }
      setPending(body.action)
      setScope(body.workspaceId)
      setError(undefined)
      setNotice(undefined)
      try {
        const next = await glossaryRequest(body, controller.signal)
        if (controller.signal.aborted) return
        if (next.workspaceId !== body.workspaceId) throw new Error()
        setCatalog(next)
        setPage(0)
        if (body.action === 'update') {
          const same = data && next.base.name === data.base.name && next.base.updatedAt === data.base.updatedAt
          setNotice(same ? 'glossCurrent' : 'glossUpdated')
        } else if (body.action !== 'list') setNotice('glossSaved')
        // A conflict reload keeps typed text, but requires a fresh confirmation against the new row.
        if (body.action !== 'list' || edit?.remove) setEdit(undefined)
        if (body.action === 'save' && edit && !edit.remove) setQuery('')
      } catch (failure) {
        if (!controller.signal.aborted) setError(hasErrorCode(failure) ? failure.code : 'unavailable')
      } finally {
        if (!controller.signal.aborted) {
          current.current = undefined
          setPending(undefined)
        }
      }
    }
    const load = (workspaceId: string | null) => void request({ action: 'list', workspaceId })
    useEffect(() => {
      load(null)
      return () => current.current?.controller.abort()
    }, [])

    function save(key: string | undefined, entry: Rule | null) {
      if (locked || !data) return
      try {
        const rules = changeGlossaryRule(data.rules, key, entry)
        void request({ action: 'save', workspaceId: scope, version: data.version, rules })
      } catch (failure) {
        setError(hasErrorCode(failure) ? failure.code : 'invalid')
      }
    }
    const button = (key: Label, onClick: () => void, options?: React.ComponentProps<typeof Button>) => h(Button, {
      variant: 'outline', size: 'sm', disabled: locked, onClick, ...options,
    }, t(key))
    const begin = (value: Edit | undefined) => {
      setEdit(value)
      setNotice(undefined)
      if (!reload) setError(undefined)
    }
    const source = (rule: EffectiveRule) => t(rule.source === 'base' ? 'glossBase' : 'glossGlobal')
    const display = ({ from, to }: Rule) => to === from ? from : `${from} → ${to ?? t('glossDisabled')}`
    const workspace = catalog?.workspaces.find(item => item.id === scope)
    const scopeName = scope === null ? t('glossGlobal') : workspace?.title || workspace?.path || scope
    const scopeLabel = workspace ? `${scopeName} · ${workspace.path}` : scopeName
    const status = pending === 'update' ? 'glossUpdating' : writing ? 'glossSaving' : pending ? 'loading' : notice
    const feedback = error ? h('div', { id: `${formId}-error`, role: 'alert', className: 'dr-gloss-feedback' },
      t(errors[error], { length: TERM_LENGTH, words: TERM_WORDS, limit: TERM_LIMIT }),
      reload && button('glossReload', () => load(scope), { disabled: false }))
      : status ? h('div', { role: 'status', className: 'dr-gloss-feedback' },
          pending && h('progress', { 'aria-hidden': true }), t(status)) : null

    function scopeRow({ workspaces }: GlossaryCatalog) {
      const items = [{ id: '', label: t('glossGlobal') }, ...workspaces.map(({ id, title, path }) => ({
        id, label: h('span', { className: 'dr-gloss-option' }, title, h('small', null, path)),
      }))]
      return h(KnobRow, {
        title: t('glossScope'), description: workspace?.path ?? t('glossPriority'),
        control: h(Menu, {
          items, open: menu, portal: true, autoFocus: true, align: 'end', selectedId: scope ?? '',
          onClose: () => setMenu(false), onSelect: id => {
            setMenu(false)
            if (id !== (scope ?? '')) load(id || null)
          },
          anchor: h(Button, { size: 'sm', variant: 'outline', disabled: writing, className: 'dr-gloss-scope',
            'aria-label': `${t('glossScope')} · ${scopeLabel}`, 'aria-haspopup': 'menu', 'aria-expanded': menu,
            onClick: () => setMenu(!menu) }, h('span', null, scopeName), h(IconChevronDownOutlineRegular, { size: 12 })),
        }),
      })
    }

    function baseRow({ base, version }: GlossaryCatalog) {
      const change = (enabled: boolean) => void request({ action: 'base', workspaceId: null, version, enabled })
      const details = [base.name, t('glossCount', { count: base.count }),
        base.updatedAt && t('glossDate', { date: base.updatedAt.slice(0, 10) })]
      return h(KnobRow, {
        title: t('glossBase'), description: details.filter(Boolean).join(' · '),
        onTitleClick: locked ? undefined : () => change(!base.enabled),
        control: h(Fragment, null,
          button('glossUpdate', () => void request({ action: 'update', workspaceId: null, version })),
          h(Switch, { label: t('glossBase'), checked: base.enabled, onChange: change, disabled: locked })),
      })
    }

    function row([key, entry]: [string, Row]) {
      const { own, parent, inactive } = entry
      const rule = own ? own : parent, { from, to } = rule
      const modify = () => begin({ key, from: !parent && from === to ? '' : from, to: to ?? parent?.to ?? from })
      const label = own ? t(scope === null ? 'glossGlobal' : 'glossWorkspace') : source(parent)
      return h(KnobRow, {
        key, title: display(rule), role: 'group', 'aria-label': `${display(rule)} · ${label}`,
        indicator: h(Tag, { tone: own ? 'info' : 'neutral' }, label),
        description: own && parent ? `${source(parent)} · ${display(parent)}` : undefined,
        feedback: inactive ? { tone: 'alert', text: t('glossInactive') } : undefined,
        control: h(Fragment, null,
          button(own && to !== null ? 'glossEdit' : 'glossOverride', modify),
          own ? button(parent ? 'glossRestore' : 'remove', () => begin({ key, remove: true }),
            { className: parent ? undefined : KNOBS_DANGER_CLASS })
            : to !== null && button('glossDisable', () => save(key, { from, to: null }))),
      })
    }

    function entries({ items, count, start, index, last }: ReturnType<typeof glossaryPage>) {
      return h(Fragment, null,
        h('div', { className: 'dr-gloss-bar' },
          h(Input, { className: 'dr-gloss-search', value: query, 'aria-label': t('glossSearch'), placeholder: t('glossSearch'),
            onChange: event => { setQuery(event.target.value); setPage(0) } }),
          button('glossAdd', () => begin({ from: '', to: '' }), { variant: 'primary' })),
        count > 0 && h('div', { key: `${index}-${query}`, className: 'dr-gloss-rows', role: 'region',
          tabIndex: 0, 'aria-label': t('glossTitle') }, items.map(row)),
        h('div', { className: `dr-gloss-bar ${KNOBS_PREVIEW_CLASS}` },
          h('span', { role: 'status' }, count ? `${start + 1}–${start + items.length} / ${count}`
            : t(query.trim() ? 'glossNoMatch' : 'glossEmpty')),
          last > 0 && h('div', { className: 'dr-gloss-actions' },
            button('glossPrev', () => setPage(index - 1), { disabled: !index }),
            button('glossNext', () => setPage(index + 1), { disabled: index === last }))))
    }

    function editor(edit: Edit) {
      const { own, parent } = (edit.key ? rows?.get(edit.key) : undefined) ?? {}
      const before = own ?? parent
      const overriding = !!parent && !own
      const cancel = () => { if (!writing) begin(undefined) }
      const action = edit.remove ? parent ? 'glossRestore' : 'remove' : 'glossSave'
      const title = edit.remove ? action : !before ? 'glossAdd' : own && own.to !== null ? 'glossEdit' : 'glossOverride'
      function field(key: 'from' | 'to', label: GlossaryLabel, options: React.InputHTMLAttributes<HTMLInputElement> & {
        'data-modal-autofocus'?: boolean
      }) {
        if (edit.remove) return null
        return h('label', null, t(label), h(Input, {
          value: edit[key], disabled: !!pending, spellCheck: false, autoComplete: 'off', ...options,
          'aria-invalid': error === 'invalid' || error === 'duplicate' && key === (edit.from.trim() ? 'from' : 'to'),
          'aria-describedby': error ? `${formId}-error` : undefined,
          onChange: event => { setEdit({ ...edit, [key]: event.target.value }); if (!reload) setError(undefined) },
        }))
      }
      return h(Modal, {
        open: true, title: t(title), onClose: cancel, closeLabel: t('cancel'), description: scopeLabel,
        className: 'dr-gloss-edit', contentClassName: 'dr-gloss-body', tone: edit.remove ? 'warning' : undefined,
        footer: h('div', { className: 'dr-gloss-actions' },
          h(Button, { variant: 'outline', ...(edit.remove && { 'data-modal-autofocus': true }), disabled: writing, onClick: cancel }, t('cancel')),
          h(Button, { variant: 'primary', className: edit.remove ? 'dr-gloss-remove' : undefined,
            type: 'submit', form: formId, disabled: locked || !edit.remove && !edit.to.trim() }, t(action))),
      },
      h('form', { id: formId, onSubmit: (event: React.FormEvent<HTMLFormElement>) => {
        event.preventDefault()
        event.stopPropagation()
        save(edit.key, edit.remove ? null : edit)
      } },
        before && h('div', null, overriding ? `${source(parent)} · ${display(parent)}` : display(before)),
        edit.remove && parent && h('small', null, `${source(parent)} · ${display(parent)}`),
        !edit.remove && h(Fragment, null,
          field('to', 'glossSpelling', { required: true, 'data-modal-autofocus': ui.isMobileDevice?.() ? undefined : true }),
          field('from', 'glossAlias', { readOnly: !!parent }),
          !parent && h('small', null, t('glossAliasHint')))), feedback)
    }

    return h(Fragment, null,
      h(Modal, { open: true, title: t('glossTitle'), closeLabel: t('glossClose'),
        onClose: () => { if (!writing || pending === 'update') close() },
        className: 'dr-gloss', contentClassName: 'dr-gloss-body' },
      h(KnobsPanel, { scope: 'dr-gloss', styles },
        catalog && scopeRow(catalog), data && scope === null && baseRow(data), !edit && feedback, result && entries(result))),
      edit && editor(edit))
  }

  return function Glossary({ t }: PanelProps) {
    const [open, setOpen] = useState(false)
    return h(Fragment, null,
      h(KnobRow, { title: t('glossTitle'), description: t('glossTip'),
        control: h(Button, { variant: 'outline', size: 'sm', 'aria-haspopup': 'dialog', onClick: () => setOpen(true) }, t('glossManage')) }),
      open && h(Manager, { t, close: () => setOpen(false) }))
  }
}

import { useCallback, useEffect, useId, useRef, useState } from 'react'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'
import { KnobRow, KnobsPanel, KNOBS_INPUT_GROUP_CLASS, KNOBS_PREVIEW_CLASS } from '@miorin/dsh-plugin-knobs-ui'
import { createGlossaryPanel } from '../lib/glossary-panel.js'
import { needsConsent, type Preferences, type SettingsSnapshot } from '../lib/preferences.js'
import { choices, modes, pendingPreferences, rulePanel, rules, saveRequest, snapshot, unavailable, validTimeout,
  type Catalog, type Choice } from '../lib/settings-state.js'

export type UI = typeof import('@deepseek-ai/dsh-client-ui-primitives')
type Props = { t: TranslateNS<'dsh-dictation-refine'> }
type State = 'loading' | 'saving' | 'unavailable' | 'saveFailed' | 'conflict' | 'saved' | 'restartRequired'
type Save = NonNullable<ReturnType<typeof saveRequest>>
const scope = 'dsh-dictation-refine'
const styles = `
.dr-settings { display: grid; gap: 22px; min-width: 0; grid-template-columns: minmax(0, 1fr) }
.dr-settings .dr-time { width: 108px; height: 32px; font-variant-numeric: tabular-nums }
.dr-settings .dr-select { max-width: min(248px, 100cqi) }
.dr-settings .dr-select span { min-width: 0; text-overflow: ellipsis; overflow: hidden; white-space: nowrap }
.dr-settings .dr-consent { margin-top: 8px; white-space: normal; overflow-wrap: anywhere }
.dr-settings .knobs-control { flex-wrap: wrap }
.dr-settings .knobs-title { overflow-wrap: anywhere }
.dr-settings .dr-mode [role=tab] { padding-inline: 10px }
@container (max-width: 440px) {
  .dr-settings .dr-rule .knobs-copy { flex: 1 }
  .dr-settings .dr-rule .knobs-control { width: auto }
  .dr-settings .dr-mode [role=tab] { padding-inline: 6px; min-width: 0; overflow: hidden; text-overflow: ellipsis }
}
`
const lastLabel = {
  rules: 'lastRules', polished: 'lastPolished', timeout: 'lastTimeout', failed: 'lastFailed', unchanged: 'lastUnchanged', manual: 'lastManual',
} as const

function useModels(provider: string, saved: SettingsSnapshot | undefined) {
  const [catalog, setCatalog] = useState<Catalog>()
  const [failed, setFailed] = useState('')
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    setCatalog(undefined)
    setFailed('')
    if (!provider) return
    const controller = new AbortController()
    const url = new URL('api/dictation-refine/models', document.baseURI)
    url.searchParams.set('provider', provider)
    async function load() {
      try {
        const response = await fetch(url, { cache: 'no-store', signal: AbortSignal.any([controller.signal, AbortSignal.timeout(30000)]) })
        const data = await response.json()
        if (!response.ok || !choices(data?.models)) throw new Error()
        if (!controller.signal.aborted) setCatalog({ provider, models: data.models })
      } catch {
        if (!controller.signal.aborted) setFailed(provider)
      }
    }
    void load()
    return () => controller.abort()
  }, [provider, attempt, saved])
  return { catalog: catalog?.provider === provider ? catalog : undefined,
    failed: !!provider && failed === provider, retry: () => setAttempt(n => n + 1) }
}

function automaticPanel({ Button, Checkbox, IconChevronDownOutlineRegular, Input, Menu, SegmentedControl, StateDot, Switch }: UI) {
  function Select({ label, value, items, disabled, onChange, placeholder }: {
    label: string, value: string, items: Choice[], disabled: boolean, onChange: (id: string) => void, placeholder: string,
  }) {
    const [open, setOpen] = useState(false)
    const name = items.find(item => item.id === value)?.name || value || placeholder
    return <Menu portal align="end" autoFocus open={open && !disabled} selectedId={value} maxVisibleRows={9}
      items={items.map(item => ({ id: item.id, label: item.name || item.id }))} onClose={() => setOpen(false)}
      onSelect={id => { setOpen(false); if (value !== id && !disabled) onChange(id) }}
      anchor={<Button size="sm" variant="outline" className="dr-select" aria-haspopup="menu" aria-expanded={open && !disabled}
        aria-label={`${label} · ${name}`} title={name} onClick={() => setOpen(!open)} disabled={disabled || !items.length}>
        <span>{name}</span><IconChevronDownOutlineRegular size={12} />
      </Button>} />
  }

  return function Automatic({ t }: Props) {
    const id = useId()
    const [saved, setSaved] = useState<SettingsSnapshot>()
    const [draft, setDraft] = useState<Preferences>()
    const [state, setState] = useState<State | undefined>('loading')
    const [consent, setConsent] = useState(false)
    const active = useRef<AbortController | undefined>(undefined)
    const request = useCallback(async (body?: Save) => {
      if (active.current) return
      const controller = active.current = new AbortController()
      setState(body ? 'saving' : 'loading')
      try {
        const response = await fetch(new URL('api/dictation-refine/settings', document.baseURI), {
          ...(body && { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
          cache: 'no-store', signal: AbortSignal.any([controller.signal, AbortSignal.timeout(30000)]),
        })
        if (controller.signal.aborted) return
        if (response.status === 409) { setState('conflict'); return }
        const data = await response.json()
        if (controller.signal.aborted) return
        if (response.ok && data?.preferences && (data.retrySupported !== true || data.preferences.autoPolish === undefined)) {
          setSaved(undefined)
          setDraft(undefined)
          setConsent(false)
          setState('restartRequired')
          return
        }
        if (!response.ok || !snapshot(data)) throw new Error()
        setSaved(data)
        setDraft(data.preferences)
        setConsent(false)
        setState(body ? 'saved' : undefined)
      } catch {
        if (!controller.signal.aborted) setState(body ? 'saveFailed' : 'unavailable')
      } finally {
        if (controller === active.current) active.current = undefined
      }
    }, [])
    useEffect(() => {
      void request()
      return () => { active.current?.abort(); active.current = undefined }
    }, [request])
    const provider = draft?.mode === 'provider' && saved?.asyncSupported && saved.providers.some(p => p.id === draft.provider)
      ? draft.provider : ''
    const { catalog, failed, retry } = useModels(provider, saved)
    const busy = state === 'loading' || state === 'saving'
    const reload = (label: string) => <Button size="sm" variant="outline" disabled={busy} onClick={() => void request()}>{label}</Button>
    if (!saved || !draft) return <KnobsPanel scope={scope} heading={t('title')} keepHeadingInAggregate
      headingAction={!busy && state !== 'restartRequired' ? reload(t('retry')) : undefined}
      feedback={{ tone: busy ? 'status' : 'alert', text: t(state ?? 'unavailable') }} />

    const locked = busy || state === 'conflict' || state === 'unavailable'
    const original = saved.preferences
    const dirty = JSON.stringify(pendingPreferences(original, draft)) !== JSON.stringify(original)
    const modelMode = draft.mode === 'apple' || draft.mode === 'provider'
    const ruleHeading = rulePanel(draft)
    const edit = (patch: Partial<Preferences>) => {
      if (locked) return
      if ('provider' in patch || 'model' in patch || 'mode' in patch || 'autoPolish' in patch) setConsent(false)
      setState(undefined)
      setDraft({ ...draft, ...patch })
    }
    const selectMode = (mode: Preferences['mode']) => {
      if (unavailable(saved, mode)) return
      edit({ mode, timeoutMs: validTimeout(draft.timeoutMs) ? draft.timeoutMs : original.timeoutMs })
    }
    const options = modes.map(value => {
      const reason = unavailable(saved, value)
      // A previously saved, now unavailable tab must still be focusable so arrow keys can leave it.
      return { value, label: t(value), disabled: !!reason && draft.mode !== value, title: reason ? t(reason) : t(value) }
    })
    const warnings = [...new Set(options.filter(item => unavailable(saved, item.value)).map(item => item.title))]
    const validModel = catalog?.models.some(item => item.id === draft.model)
    const modelIssue = !saved.asyncSupported ? undefined : failed ? 'modelsFailed' : !provider ? draft.provider ? 'missingProvider' : undefined
      : !catalog ? 'modelsLoading' : !catalog.models.length ? 'noModels' : draft.model && !validModel ? 'missingModel' : undefined
    const submission = dirty && !locked && saveRequest(saved, draft, catalog, consent)
    const source = original.mode === 'provider' ? `${t('provider')} · ${original.provider} / ${original.model}` : t(original.mode)
    const savedMode = original.mode === 'provider' || original.mode === 'apple'
      ? `${source} · ${t(original.autoPolish ? 'autoLabel' : 'manualLabel')}` : source
    const problem = state === 'conflict' || state === 'unavailable' || state === 'saveFailed'
    const result = saved.last
    return <>
      <KnobsPanel scope={scope} heading={t('title')} keepHeadingInAggregate styles={styles}>
        <KnobRow title={t('cleanup')} description={t('support')} wrap="wide"
          extraCopy={warnings.length > 0 && <p className={KNOBS_PREVIEW_CLASS}>{warnings.join(' ')}</p>}
          control={<SegmentedControl className="dr-mode" id={id} label={t('cleanup')} options={options} value={draft.mode}
            onChange={selectMode} disabled={locked} />} />
        <KnobRow title={t('last')} description={<span role="status">{t(result ? lastLabel[result] : 'noLast')}</span>}
          indicator={<StateDot state={busy ? 'ongoing' : !result || result === 'unchanged' || result === 'manual' ? 'idle'
            : result === 'failed' || result === 'timeout' ? 'warning' : 'done'} />}
          control={!dirty ? reload(t('refresh')) : undefined} />
      </KnobsPanel>
      <div className="dr-settings" id={`${id}-${draft.mode}-panel`} role="tabpanel" aria-labelledby={`${id}-${draft.mode}`}>
        {draft.mode === 'raw' && <KnobsPanel scope={scope}>
          <p className={KNOBS_PREVIEW_CLASS}>{t(saved.renewConsent ? 'renewConsent' : 'rawHint')}</p>
        </KnobsPanel>}
        {modelMode && <KnobsPanel scope={scope} heading={t('polish')} keepHeadingInAggregate>
          <KnobRow className="dr-rule" title={t('autoPolish')} description={t(draft.autoPolish ? 'detail' : 'manualDetail')}
            descriptionId={`${id}-auto`} onTitleClick={!locked ? () => edit({ autoPolish: !draft.autoPolish }) : undefined}
            control={<Switch label={t('autoPolish')} checked={draft.autoPolish} disabled={locked}
              describedBy={`${id}-auto`} onChange={autoPolish => edit({ autoPolish })} />} />
          {draft.mode === 'apple' ? <KnobRow title={t('appleModel')} description={t('appleHint')} /> : <>
            <KnobRow title={t('service')} description={t('privacy')} wrap="wide"
              control={<Select label={t('service')} value={draft.provider} placeholder={t('choose')} items={saved.providers}
                disabled={locked || !saved.asyncSupported} onChange={provider => edit({ provider, model: '' })} />} />
            <KnobRow title={t('model')} wrap="wide" feedback={modelIssue ? { tone: modelIssue === 'modelsLoading' ? 'status' : 'alert',
              text: t(modelIssue) } : undefined}
              control={<><Select label={t('model')} value={draft.model} placeholder={t('choose')} items={catalog?.models ?? []}
                disabled={locked || !catalog} onChange={model => edit({ model })} />
                {(failed || catalog?.models.length === 0) && <Button size="sm" variant="outline" disabled={locked} onClick={retry}>{t('retry')}</Button>}</>} />
          </>}
          <KnobRow title={t('timeout')} titleFor={`${id}-time`} description={t('range')} descriptionId={`${id}-range`} wrap="wide"
            control={<span className={KNOBS_INPUT_GROUP_CLASS}><Input type="number" inputMode="numeric" className="dr-time" id={`${id}-time`}
              value={Number.isNaN(draft.timeoutMs) ? '' : draft.timeoutMs} disabled={locked} min={500} max={15000} step={1}
              aria-describedby={`${id}-range`} aria-invalid={!validTimeout(draft.timeoutMs)} onChange={e => edit({ timeoutMs: e.target.valueAsNumber })} /></span>} />
          {needsConsent(original, draft) && validModel && <Checkbox className="dr-consent" disabled={locked}
            checked={consent} onChange={setConsent} label={t(draft.autoPolish ? 'consent' : 'manualConsent',
              { provider: draft.provider, model: draft.model })} />}
        </KnobsPanel>}
        {ruleHeading && <KnobsPanel scope={scope} heading={t(ruleHeading)} keepHeadingInAggregate>
          {rules.map(key => {
            const change = (value: boolean) => edit({ rules: { ...draft.rules, [key]: value } })
            const example = t(({ pauses: 'pauseHint', repeats: 'repeatHint', initials: 'initialHint',
              spacing: 'spacingHint', fillers: 'fillerHint' } as const)[key])
            return <KnobRow key={key} className="dr-rule" title={t(key)} description={example} descriptionId={`${id}-${key}`}
              onTitleClick={!locked ? () => change(!draft.rules[key]) : undefined}
              control={<Switch label={t(key)} checked={draft.rules[key]} disabled={locked} describedBy={`${id}-${key}`} onChange={change} />} />
          })}
        </KnobsPanel>}
      </div>
      <KnobsPanel scope={scope} feedback={state ? { text: t(state), tone: problem ? 'alert' : 'status' } : undefined}>
        <KnobRow title={t('current', { mode: savedMode })} description={dirty ? t('pending') : undefined}
          control={state === 'conflict' || state === 'unavailable' ? reload(t('retry')) : <>
            {dirty && <Button size="sm" variant="outline" disabled={busy} onClick={() => {
              setDraft(original); setConsent(false); setState(undefined)
            }}>{t('cancel')}</Button>}
            <Button size="sm" variant="primary" disabled={!submission} onClick={() => submission && void request(submission)}>{t('apply')}</Button>
          </>} />
      </KnobsPanel>
    </>
  }
}

export function createSettings(ui: UI | undefined) {
  const shared = ui && ['Button', 'Input', 'Switch', 'Menu', 'IconChevronDownOutlineRegular'].every(key => ui[key as keyof UI])
  const Glossary = shared && [ui.Modal, ui.Tag].every(Boolean) ? createGlossaryPanel(ui) : undefined
  const Automatic = shared && [ui.SegmentedControl, ui.Checkbox, ui.StateDot].every(Boolean) ? automaticPanel(ui) : undefined
  return function Settings({ t }: Props) {
    const warning = <p role="alert">{t('incompatible')}</p>
    return <div className="dr-settings">
      {Automatic ? <Automatic t={t} /> : warning}
      {Glossary && <KnobsPanel scope={scope} heading={t('manual')} keepHeadingInAggregate>
        <p className={KNOBS_PREVIEW_CLASS}>{t('manualHint')}</p>
        <Glossary t={t} />
      </KnobsPanel>}
      {!Glossary && Automatic && warning}
    </div>
  }
}

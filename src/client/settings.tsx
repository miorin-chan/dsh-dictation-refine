import { useCallback, useEffect, useId, useRef, useState, useSyncExternalStore } from 'react'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'
import { KnobRow, KnobsPanel, KNOBS_INPUT_GROUP_CLASS, KNOBS_PREVIEW_CLASS } from '@miorin/dsh-plugin-knobs-ui'
import { createGlossaryPanel } from '../lib/glossary-panel.js'
import { needsConsent, type Preferences, type SettingsSnapshot } from '../lib/preferences.js'
import { choices, displayedMode, modeOptions, polishControl, rulePanel, rules, settingsWriter, snapshot, unavailable, validTimeout,
  type Catalog, type Choice } from '../lib/settings-state.js'

export type UI = typeof import('@deepseek-ai/dsh-client-ui-primitives')
type Props = { t: TranslateNS<'dsh-dictation-refine'> }
type State = 'loading' | 'saving' | 'unavailable' | 'saveFailed' | 'conflict' | 'saved' | 'restartRequired'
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

function useModels(provider: string) {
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
  }, [provider, attempt])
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

  function Timeout({ value, locked, id, onChange }: {
    value: number; locked: boolean; id: string; onChange: (value: number) => void
  }) {
    const [input, setInput] = useState<number>()
    const current = input ?? value
    return <Input type="number" inputMode="numeric" className="dr-time" id={`${id}-time`}
      value={Number.isNaN(current) ? '' : current} disabled={locked} min={500} max={15000} step={1}
      aria-describedby={`${id}-range`} aria-invalid={!validTimeout(current)}
      onChange={e => setInput(e.target.valueAsNumber)}
      onKeyDown={e => {
        if (e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); e.currentTarget.blur() }
      }}
      onBlur={e => {
        const next = e.currentTarget.valueAsNumber
        setInput(undefined)
        if (validTimeout(next) && next !== value) onChange(next)
      }} />
  }

  return function Automatic({ t }: Props) {
    const id = useId()
    const [saved, setSaved] = useState<SettingsSnapshot>()
    const [changes, setChanges] = useState<Preferences>()
    const [state, setState] = useState<State | undefined>('loading')
    const [consent, setConsent] = useState(false)
    const writer = useRef<ReturnType<typeof settingsWriter> | undefined>(undefined)
    const active = useRef<AbortController | undefined>(undefined)
    const load = useCallback(async () => {
      if (active.current) return
      const controller = active.current = new AbortController()
      setState('loading')
      try {
        const url = new URL('api/dictation-refine/settings', document.baseURI)
        const response = await fetch(url, {
          cache: 'no-store', signal: AbortSignal.any([controller.signal, AbortSignal.timeout(30000)]),
        })
        const data = await response.json()
        if (controller.signal.aborted) return
        setChanges(undefined)
        setConsent(false)
        if (response.ok && data?.preferences && (data.retrySupported !== true || data.preferences.autoPolish === undefined
          || data.macHost === undefined || data.manualOnly === undefined)) {
          setSaved(undefined)
          setState('restartRequired')
          return
        }
        if (!response.ok || !snapshot(data)) throw new Error()
        writer.current = settingsWriter(data, async body => {
          setState('saving')
          const result = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body), cache: 'no-store', signal: AbortSignal.timeout(30000) })
          if (!result.ok) throw result
          const next = await result.json()
          if (!snapshot(next)) throw new Error('Invalid settings')
          return next
        }, (next, submitted) => {
          setSaved(next)
          setChanges(latest => latest === submitted ? undefined : latest)
          setConsent(false)
          setState('saved')
        })
        setSaved(data)
        setState(undefined)
      } catch {
        if (!controller.signal.aborted) setState('unavailable')
      } finally {
        if (controller === active.current) active.current = undefined
      }
    }, [])
    useEffect(() => {
      void load()
      return () => { active.current?.abort(); active.current = undefined }
    }, [load])
    const draft = changes ?? saved?.preferences
    const provider = draft?.mode === 'provider' && saved?.asyncSupported && saved.providers.some(p => p.id === draft.provider)
      ? draft.provider : ''
    const { catalog, failed, retry } = useModels(provider)
    useEffect(() => {
      if (!changes) return
      void writer.current?.(changes, catalog, consent).catch(error => {
        setConsent(false)
        setChanges(undefined)
        setState(error?.status === 409 ? 'conflict' : 'saveFailed')
      })
    }, [changes, catalog, consent])
    const busy = state === 'loading' || state === 'saving'
    const reload = (label: string) => <Button size="sm" variant="outline" disabled={busy} onClick={() => void load()}>{label}</Button>
    if (!saved || !draft) return <KnobsPanel scope={scope} heading={t('title')} keepHeadingInAggregate
      headingAction={!busy && state !== 'restartRequired' ? reload(t('retry')) : undefined}
      feedback={{ tone: busy ? 'status' : 'alert', text: t(state ?? 'unavailable') }} />

    const locked = state === 'loading' || state === 'conflict' || state === 'unavailable'
    const original = saved.preferences
    const pending = needsConsent(original, draft)
    const modelMode = draft.mode === 'apple' || draft.mode === 'provider'
    const selected = displayedMode(saved, draft)
    const ruleHeading = selected === 'rules' && rulePanel(draft)
    const edit = (patch: Partial<Preferences>) => {
      if (locked) return
      if ('provider' in patch || 'model' in patch || 'mode' in patch || 'autoPolish' in patch) setConsent(false)
      setState(previous => previous === 'saving' ? previous : undefined)
      setChanges(previous => ({ ...(previous ?? original), ...patch }))
    }
    const selectMode = (mode: Preferences['mode']) => {
      if (unavailable(saved, mode)) return
      edit({ mode })
    }
    const visible = modeOptions(saved)
    const options = visible.map(({ value, reason }) => {
      // A previously saved, now unavailable tab must still be focusable so arrow keys can leave it.
      return { value, label: t(value), disabled: !!reason && draft.mode !== value, title: reason ? t(reason) : t(value) }
    })
    const warnings = [...new Set(visible.flatMap(({ reason }) => reason ? [t(reason)] : []))]
    const validModel = catalog?.models.some(item => item.id === draft.model)
    const unavailableModel = !!unavailable(saved, draft.mode) || (draft.mode === 'provider' && !validModel)
    const auto = polishControl(saved, draft)
    const autoLocked = locked || auto.disabled
    const modelIssue = !saved.asyncSupported ? undefined : failed ? 'modelsFailed' : !provider ? draft.provider ? 'missingProvider' : undefined
      : !catalog ? 'modelsLoading' : !catalog.models.length ? 'noModels' : draft.model && !validModel ? 'missingModel' : undefined
    const source = original.mode === 'provider' ? `${t('provider')} · ${original.provider} / ${original.model}` : t(original.mode)
    const savedMode = original.mode === 'provider' || original.mode === 'apple'
      ? `${source} · ${t(polishControl(saved, original).checked ? 'autoLabel' : 'manualLabel')}`
      : t(displayedMode(saved, original))
    const problem = state === 'conflict' || state === 'unavailable' || state === 'saveFailed'
    const result = saved.last
    return <>
      <KnobsPanel scope={scope} heading={t('title')} keepHeadingInAggregate styles={styles}>
        <KnobRow title={t('cleanup')} description={t('support')} wrap="wide"
          extraCopy={warnings.length > 0 && <p className={KNOBS_PREVIEW_CLASS}>{warnings.join(' ')}</p>}
          control={<SegmentedControl className="dr-mode" id={id} label={t('cleanup')} options={options} value={selected}
            onChange={selectMode} disabled={locked} />} />
        <KnobRow title={t('last')} description={<span role="status">{t(result ? lastLabel[result] : 'noLast')}</span>}
          indicator={<StateDot state={busy ? 'ongoing' : !result || result === 'unchanged' || result === 'manual' ? 'idle'
            : result === 'failed' || result === 'timeout' ? 'warning' : 'done'} />}
          control={!pending && !locked ? reload(t('refresh')) : undefined} />
      </KnobsPanel>
      <div className="dr-settings" id={`${id}-${selected}-panel`} role="tabpanel" aria-labelledby={`${id}-${selected}`}>
        {selected === 'raw' && <KnobsPanel scope={scope}>
          <p className={KNOBS_PREVIEW_CLASS}>{t(saved.renewConsent ? 'renewConsent' : 'rawHint')}</p>
        </KnobsPanel>}
        {modelMode && <KnobsPanel scope={scope} heading={t('polish')} keepHeadingInAggregate>
          <KnobRow className="dr-rule" title={t('autoPolish')} description={t(auto.description)}
            descriptionId={`${id}-auto`} onTitleClick={!autoLocked ? () => edit({ autoPolish: !auto.checked }) : undefined}
            control={<Switch label={t('autoPolish')} checked={auto.checked} disabled={autoLocked}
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
            control={<span className={KNOBS_INPUT_GROUP_CLASS}><Timeout value={draft.timeoutMs} id={id} locked={locked || unavailableModel}
              onChange={timeoutMs => edit({ timeoutMs })} /></span>} />
          {pending && validModel && <Checkbox className="dr-consent" disabled={locked || busy}
            checked={consent} onChange={setConsent} label={t(auto.checked ? 'consent' : 'manualConsent',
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
        <KnobRow title={t('current', { mode: savedMode })} description={pending && !busy ? t('pending') : undefined}
          control={state === 'conflict' || state === 'unavailable' ? reload(t('retry')) : undefined} />
      </KnobsPanel>
    </>
  }
}

export function createSettings(ui: UI | undefined, speech: { subscribe: (listener: () => void) => () => void; read: () => string }) {
  const shared = ui && ['Button', 'Input', 'Switch', 'Menu', 'IconChevronDownOutlineRegular'].every(key => ui[key as keyof UI])
  const Glossary = shared && [ui.Modal, ui.Tag].every(Boolean) ? createGlossaryPanel(ui) : undefined
  const Automatic = shared && [ui.SegmentedControl, ui.Checkbox, ui.StateDot].every(Boolean) ? automaticPanel(ui) : undefined
  return function Settings({ t }: Props) {
    const engine = useSyncExternalStore(speech.subscribe, speech.read)
    const warning = <p role="alert">{t('incompatible')}</p>
    return <div className="dr-settings">
      {Automatic ? <Automatic key={engine} t={t} /> : warning}
      {Glossary && <KnobsPanel scope={scope} heading={t('manual')} keepHeadingInAggregate>
        <p className={KNOBS_PREVIEW_CLASS}>{t('manualHint')}</p>
        <Glossary t={t} />
      </KnobsPanel>}
      {!Glossary && Automatic && warning}
    </div>
  }
}

import { useCallback, useEffect, useId, useRef, useState, useSyncExternalStore } from 'react'
import type { registerVoice } from './voice.js'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'
import { KnobRow, KnobsPanel, KNOBS_INPUT_GROUP_CLASS } from '@miorin/dsh-plugin-knobs-ui'
import { defaults, isAppleReason, isPlan, modelName, needsConsent, valid, validTimeout, type Choice, type Preferences, type Settings } from '../lib/preferences.js'

const APPLE_REASON_KEY = {
  unsupportedOS: 'appleUnsupportedOS',
  noToolchain: 'appleNoToolchain',
  deviceNotEligible: 'appleDeviceNotEligible',
  notEnabled: 'appleNotEnabled',
  modelNotReady: 'appleModelNotReady',
  unavailable: 'needsApple',
} as const

function appleHintKey(saved: Settings) {
  if (saved.appleAvailable) return 'appleHint'
  return saved.appleReason ? APPLE_REASON_KEY[saved.appleReason] : 'needsApple'
}

type Catalog = { provider: string; models: Choice[] }
function choices(data: unknown): data is Choice[] {
  return Array.isArray(data) && data.every(item => typeof item?.id === 'string' && typeof item.name === 'string')
}

export type UI = typeof import('@deepseek-ai/dsh-client-ui-primitives')
type Props = { t: TranslateNS<'dsh-dictation-refine'> }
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
  .dr-settings .dr-mode [role=tab] { padding-inline: 6px; min-width: 0; overflow: hidden; text-overflow: ellipsis }
}
`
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

function panel({ Button, Checkbox, IconChevronDownOutlineRegular, Input, Menu, SegmentedControl, Switch }: UI,
  voice: ReturnType<typeof registerVoice>) {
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

  function Timeout({ value, locked, id, onChange, onDirty }: {
    value: number; locked: boolean; id: string; onChange: (value: number) => void; onDirty: (dirty: boolean) => void
  }) {
    const [input, setInput] = useState<number>()
    const current = input ?? value
    useEffect(() => () => onDirty(false), [onDirty])
    return <Input type="number" inputMode="numeric" className="dr-time" id={`${id}-time`}
      value={Number.isNaN(current) ? '' : current} disabled={locked} min={500} max={15000} step={1}
      aria-describedby={`${id}-range`} aria-invalid={!validTimeout(current)}
      onChange={e => { setInput(e.target.valueAsNumber); onDirty(true) }}
      onKeyDown={e => {
        if (e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); e.currentTarget.blur() }
      }}
      onBlur={e => {
        const next = e.currentTarget.valueAsNumber
        setInput(undefined)
        onDirty(false)
        if (validTimeout(next) && next !== value) onChange(next)
      }} />
  }

  return function PreferencesPanel({ t }: Props) {
    const connected = useSyncExternalStore(voice.subscribe, voice.read)
    const id = useId()
    const [saved, setSaved] = useState<Settings>()
    const [changes, setChanges] = useState<Preferences>()
    const [state, setState] = useState<'loading' | 'saved' | 'conflict' | 'saveFailed'>('loading')
    const [saving, setSaving] = useState(false)
    const [attempt, reload] = useState(0)
    const sync = useRef<{ clean: boolean; timeout: boolean; read?: AbortController; channel?: BroadcastChannel }>({ clean: false, timeout: false })
    sync.current.clean = !!saved && !changes && !saving && state === 'saved'
    const canSync = () => sync.current.clean && !sync.current.timeout
    const cancelSync = () => { sync.current.read?.abort(); sync.current.read = undefined }
    const onTimeoutDirty = useCallback((dirty: boolean) => {
      sync.current.timeout = dirty
      if (dirty) cancelSync()
    }, [])
    useEffect(() => {
      cancelSync()
      sync.current.clean = false
      const controller = new AbortController()
      setState('loading')
      void settings(controller.signal).then(value => {
        if (!controller.signal.aborted) { setSaved(value); setChanges(undefined); setState('saved') }
      }, () => { if (!controller.signal.aborted) setState('conflict') })
      return () => controller.abort()
    }, [attempt])
    useEffect(() => {
      const refresh = (force = false) => {
        if (!canSync() || (sync.current.read && !force)) return
        cancelSync()
        const controller = sync.current.read = new AbortController()
        void settings(controller.signal).then(value => {
          if (!controller.signal.aborted && canSync()) setSaved(value)
        }, () => {}).finally(() => { if (sync.current.read === controller) sync.current.read = undefined })
      }
      const onFocus = () => refresh()
      const onVisible = () => { if (!document.hidden) refresh() }
      window.addEventListener('focus', onFocus)
      document.addEventListener('visibilitychange', onVisible)
      let channel: BroadcastChannel | undefined
      try {
        channel = sync.current.channel = new BroadcastChannel(scope)
        channel.onmessage = () => refresh(true)
      } catch { /* focus revalidates without BroadcastChannel */ }
      return () => {
        window.removeEventListener('focus', onFocus)
        document.removeEventListener('visibilitychange', onVisible)
        channel?.close()
        if (sync.current.channel === channel) sync.current.channel = undefined
        cancelSync()
      }
    }, [])

    const draft = changes ?? saved?.preferences
    const usingDSH = draft?.mode !== 'raw' && draft?.target === 'provider'
    const provider = usingDSH && saved?.providers.some(p => p.id === draft.provider) ? draft.provider : ''
    const { catalog, failed, retry } = useModels(provider)
    const refresh = <Button size="sm" variant="outline" onClick={() => reload(n => n + 1)}>{t('retry')}</Button>
    if (!saved || !draft || state === 'loading') return <KnobsPanel scope={scope} heading={t('title')}
      headingAction={state === 'conflict' ? refresh : undefined}
      feedback={{ tone: state === 'loading' ? 'status' : 'alert', text: t(state === 'loading' ? 'loading' : 'modelsFailed') }} />

    const original = saved.preferences
    const locked = saving || state === 'conflict'
    const pending = needsConsent(original, draft)
    const local = draft.target === 'local'
    const localMissing = local && !!draft.model && !saved.localModels.some(m => m.id === draft.model)
    const validModel = catalog?.models.some(item => item.id === draft.model)
    const issue = !saved.providers.length ? 'needsProvider' : failed ? 'modelsFailed' : !provider ? draft.provider ? 'missingProvider' : undefined
      : !catalog ? 'modelsLoading' : !catalog.models.length ? 'noModels' : draft.model && !validModel ? 'missingModel' : undefined
    const name = original.target === 'local' ? saved.localModels.find(m => m.id === original.model)?.name : undefined
    const active = original.mode === 'raw' ? t('raw') : `${t(original.mode)} · ${name ?? modelName(original, t('apple'))}${original.terms ? ` · ${t('terms')}` : ''}`
    function edit(patch: Partial<Preferences>, confirm = false) {
      if (locked) return
      sync.current.clean = false
      cancelSync()
      const next = { ...draft!, ...patch }
      setChanges(next)
      setState('saved')
      if (!valid(next) || (needsConsent(original, next) && !confirm)) return
      setSaving(true)
      void settings(AbortSignal.timeout(12000), { preferences: next, revision: saved!.revision,
        ...(confirm && { consent: 'transcript', termsConsent: next.terms }) }).then(value => {
        setSaved(value)
        try { sync.current.channel?.postMessage('reload') } catch { /* ignore */ }
      }, error => {
        setState(error?.status === 409 ? 'conflict' : 'saveFailed')
      }).finally(() => { setChanges(undefined); setSaving(false) })
    }
    const feedback = state === 'conflict' || state === 'saveFailed' ? { tone: 'alert' as const, text: t(state) }
      : !connected ? { tone: 'status' as const, text: t('offline') } : undefined
    return <div className="dr-settings" aria-busy={saving}>
      <KnobsPanel scope={scope} heading={t('title')} keepHeadingInAggregate styles={styles} feedback={feedback}>
        <KnobRow title={connected ? t('current', { mode: active }) : active} wrap="wide"
          description={t(draft.mode === 'auto' ? 'detail' : draft.mode === 'manual' ? 'manualDetail' : saved.renewConsent ? 'renewConsent' : 'rawHint')}
          control={<SegmentedControl id={id} className="dr-mode" label={t('title')} disabled={locked} value={draft.mode}
            options={(['raw', 'manual', 'auto'] as const).map(value => ({ value, label: t(value) }))}
            onChange={mode => edit(mode === 'raw' ? { ...original, mode, terms: false }
              : localMissing && draft.mode === 'raw' ? { mode, model: '' }
              : draft.target === 'apple' && !saved.appleAvailable && draft.mode === 'raw'
                ? { mode, target: 'provider', terms: false } : { mode })} />} />
        {draft.mode !== 'raw' && <>
          {(saved.macHost || saved.localModels.length > 0 || local) && <KnobRow title={t('model')} wrap="wide"
            description={local ? t('localHint') : saved.macHost ? t(appleHintKey(saved)) : undefined}
            control={<SegmentedControl<Preferences['target']> id={`${id}-target`} className="dr-mode" label={t('model')} disabled={locked} value={draft.target}
              options={[...(saved.macHost ? [{ value: 'apple' as const, label: t('apple'), disabled: !saved.appleAvailable && draft.target !== 'apple' }] : []),
                ...(local || saved.localModels.length ? [{ value: 'local' as const, label: t('local') }] : []),
                { value: 'provider', label: t('provider') }]} onChange={target => edit({ target, terms: false,
                  ...((local || target === 'local') && { provider: '', model: '' }) })} />} />}
          {local && <KnobRow title={t('local')} wrap="wide"
            feedback={localMissing || !saved.localModels.length ? { tone: 'alert', text: t('missingModel') } : undefined}
            control={<Select label={t('local')} value={draft.model} items={saved.localModels} placeholder={t('choose')}
              disabled={locked} onChange={model => edit({ model, terms: false,
                timeoutMs: original.target !== 'local' && draft.timeoutMs === defaults.timeoutMs ? 15000 : draft.timeoutMs })} />} />}
          {usingDSH && <>
            <KnobRow title={t('service')} description={t('privacy')} wrap="wide"
              control={<Select label={t('service')} value={draft.provider} placeholder={t('choose')} items={saved.providers}
                disabled={locked} onChange={provider => edit({ provider, model: '', terms: false })} />} />
            <KnobRow title={t('model')} wrap="wide" feedback={issue ? { tone: issue === 'modelsLoading' ? 'status' : 'alert', text: t(issue) } : undefined}
              control={<><Select label={t('model')} value={draft.model} placeholder={t('choose')} items={catalog?.models ?? []}
                disabled={locked || !catalog} onChange={model => edit({ model, terms: false })} />
                {(failed || catalog?.models.length === 0) && <Button size="sm" variant="outline" disabled={locked} onClick={retry}>{t('retry')}</Button>}</>} />
          </>}
          <KnobRow title={t('terms')} description={t('termsHint')} descriptionId={`${id}-terms`}
            control={<Switch label={t('terms')} describedBy={`${id}-terms`} checked={draft.terms} disabled={locked}
              onChange={terms => edit({ terms })} />} />
          <KnobRow title={t('timeout')} titleFor={`${id}-time`} description={t('range')} descriptionId={`${id}-range`} wrap="wide"
            control={<span className={KNOBS_INPUT_GROUP_CLASS}><Timeout value={draft.timeoutMs} id={id} locked={locked}
              onDirty={onTimeoutDirty} onChange={timeoutMs => edit({ timeoutMs })} /></span>} />
          {pending && (validModel ? <Checkbox className="dr-consent" disabled={locked} checked={saving} onChange={() => edit({}, true)}
            label={t(draft.mode === 'auto' ? 'consent' : 'manualConsent', { provider: draft.provider, model: draft.model })
              + (draft.terms ? ` ${t('termsHint')}` : '')} /> : <p role="status">{t('pending')}</p>)}
        </>}
        {state === 'conflict' && refresh}
        {(pending || (local && !draft.model)) && !locked && <Button size="sm" onClick={() => setChanges(undefined)}>{t('cancel')}</Button>}
      </KnobsPanel>
    </div>
  }
}

async function settings(signal: AbortSignal, body?: object): Promise<Settings> {
  const response = await fetch(new URL('api/dictation-refine/settings', document.baseURI), {
    signal: AbortSignal.any([signal, AbortSignal.timeout(12000)]), cache: 'no-store',
    ...(body && { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
  })
  if (!response.ok) throw response
  const data = await response.json()
  if (!choices(data?.providers) || !choices(data.localModels) || typeof data.macHost !== 'boolean' || typeof data.appleAvailable !== 'boolean'
    || (data.appleReason !== undefined && !isAppleReason(data.appleReason))
    || !isPlan(data)) throw new Error('Invalid settings')
  return data as Settings
}

export function createSettings(ui?: UI, voice?: ReturnType<typeof registerVoice>) {
  return ui && voice ? panel(ui, voice) : ({ t }: Props) => <p role="alert">{t('incompatible')}</p>
}

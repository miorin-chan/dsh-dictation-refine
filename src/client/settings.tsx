import { useEffect, useId, useRef, useState, useSyncExternalStore, type Ref } from 'react'
import { fetchBridge } from '@miorin/dsh-http-bridge/client'
import type { registerVoice } from './voice.js'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'
import { KnobItem, KnobRow, KnobsPanel, KNOBS_INPUT_GROUP_CLASS } from '@miorin/dsh-plugin-knobs-ui'
import { MorphismsPrimitivesProvider, PipelineEditor, type MorphismsPrimitives } from '@miorin/text-morphisms/react'
import { parseNumberInput, type PipelineSpec } from '@miorin/text-morphisms/core'
import { createLocalModelsDialog } from './local-models.js'
import { createStepHandle, StepOrder } from './step-order.js'
import {
  activeLocalModels,
  createDictationRegistry,
  hasActiveRewrite,
  primaryModelIndex,
  usesPrimaryModel,
  resolvePipeline,
} from '../lib/pipeline.js'
import { pipelineMessages } from './pipeline-messages.js'
import {
  acceptsReferences, defaults, disclosures, duplicateLocal, needsConsent, resolveLocalTargetView, valid,
  type Choice, type Preferences, type Settings,
} from '../lib/preferences.js'
import { createSettingsStore, isChoices, type SettingsStore, type SettingsView } from '../lib/settings-store.js'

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

const referenceOptions = [
  { field: 'terms', label: 'terms', hint: 'termsBrief' },
  { field: 'useExamples', label: 'examples', hint: 'examplesBrief' },
] as const

type Catalog = { provider: string; models: Choice[] }

export type UI = typeof import('@deepseek-ai/dsh-client-ui-primitives')
type Props = { t: TranslateNS<'dsh-dictation-refine'>; language?: string; store?: SettingsStore }
const scope = 'dsh-dictation-refine'
/** Wait limits in seconds. Preferences keep milliseconds. */
const WAIT = { min: 0.5, max: 15 }
const styles = `
.dr-settings { display: grid; gap: 28px; min-width: 0; grid-template-columns: minmax(0, 1fr) }
.dr-settings .dr-number { width: 64px; height: 32px; font-variant-numeric: tabular-nums }
.dr-settings .dr-number input { text-align: end; appearance: textfield }
.dr-settings .dr-number input::-webkit-inner-spin-button { display: none }
.dr-settings .dr-unit { font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-tertiary) }
.dr-settings .dr-select { max-width: min(248px, 100cqi) }
.dr-settings .dr-select span { min-width: 0; text-overflow: ellipsis; overflow: hidden; white-space: nowrap }
.dr-settings .dr-more { width: 28px; padding: 0; color: var(--dsw-alias-label-tertiary) }
.dr-settings .dr-help { display: inline-flex; align-items: center; justify-content: center; padding: 2px; border: 0; border-radius: 4px; background: none; color: var(--dsw-alias-label-tertiary); cursor: pointer }
.dr-settings .dr-help:focus-visible { outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset: 1px }
@media (hover: hover) {
  .dr-settings .dr-help:hover { color: var(--dsw-alias-label-primary) }
}
.dr-settings .knobs-control { flex-wrap: wrap }
.dr-settings .knobs-title { overflow-wrap: anywhere }
.dr-settings .dr-mode [role=tab] { padding-inline: 10px }
.dr-settings .dr-status { display: flex; align-items: center; justify-content: space-between; gap: 12px }
.dr-settings .dr-status > :last-child { flex: none }
.dr-settings .dr-note { margin: -5px 0 8px; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-tertiary); overflow-wrap: anywhere }
.dr-settings .tm-pipeline-track { margin: 0; padding: 0; list-style: none }
.dr-settings .tm-node-card { padding: 12px 0 }
.dr-settings .tm-pipeline-track:has([data-dragging]) .tm-node-card { translate: 0 var(--dr-offset, 0) }
.dr-settings .tm-pipeline-track:has([data-dragging]) .tm-node-order { font-size: 0 }
.dr-settings .tm-pipeline-track:has([data-dragging]) .tm-node-order::before { content: var(--dr-order); font-size: 12px }
.dr-settings .tm-node-card:first-child { padding-top: 4px }
.dr-settings .tm-node-card + .tm-node-card { border-top: 0.5px solid var(--dsw-alias-border-l1) }
.dr-settings .tm-node-header { position: relative; display: grid; grid-template-columns: 12px minmax(0, 1fr) auto; gap: 0 8px }
.dr-settings .tm-node-header:has(.dr-grip) { padding-inline-start: 28px }
.dr-settings .dr-order-status { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%) }
.dr-settings .dr-grip { position: absolute; inset-inline-start: -4px; top: -4px; width: 28px; height: 28px; padding: 0; color: var(--dsw-alias-label-tertiary); cursor: grab; touch-action: none; user-select: none }
.dr-settings .tm-node-card[data-dragging] { position: relative; z-index: 1; border-color: transparent }
.dr-settings .tm-node-card[data-dragging]::before { content: ''; position: absolute; inset: 0 -6px; z-index: -1; border-radius: 8px; background: var(--dsw-alias-bg-base); box-shadow: 0 0 0 1px var(--dsw-alias-state-business-primary), 0 4px 12px var(--dsw-alias-border-l1) }
.dr-settings .dr-grip:active, .dr-settings [data-dragging] .dr-grip { cursor: grabbing; color: var(--dsw-alias-state-business-primary) }
@media (prefers-reduced-motion: no-preference) {
  .dr-settings .tm-pipeline-track:has([data-dragging]) .tm-node-card:not([data-dragging]) { transition: translate 130ms ease }
}
.dr-settings .tm-node-order { font-size: 12px; line-height: 20px; font-variant-numeric: tabular-nums; color: var(--dsw-alias-label-tertiary) }
.dr-settings .tm-node-copy { display: flex; flex-direction: column; gap: 3px; min-width: 0 }
.dr-settings .tm-node-title { display: flex; flex-wrap: wrap; align-items: center; gap: 2px 8px; font-size: 13.5px; line-height: 20px; font-weight: 500; color: var(--dsw-alias-label-primary) }
.dr-settings .tm-node-card[data-enabled="false"] .tm-node-title { color: var(--dsw-alias-label-tertiary) }
.dr-settings .tm-node-toggle { display: inline-flex; align-items: center; gap: 4px; padding: 0; border: 0; border-radius: 4px; background: none; color: inherit; font: inherit; text-align: start; cursor: pointer }
.dr-settings .tm-node-toggle:focus-visible { outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset: 2px }
.dr-settings .tm-node-chevron { flex: none; color: var(--dsw-alias-label-tertiary); transition: transform 120ms ease }
.dr-settings .tm-node-toggle[aria-expanded="true"] .tm-node-chevron { transform: rotate(90deg) }
.dr-settings .tm-node-desc, .dr-settings .tm-node-missing { font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-tertiary); overflow-wrap: anywhere }
.dr-settings .tm-node-actions { display: flex; align-items: center; gap: 8px }
.dr-settings .tm-badge { font-size: 11px; line-height: 16px; font-weight: 400; color: var(--dsw-alias-label-tertiary) }
.dr-settings .tm-node-config, .dr-settings .tm-node-missing { margin-inline-start: 24px }
.dr-settings .tm-schema-form { display: grid; gap: 12px; padding-top: 12px }
.dr-settings .tm-field { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px 12px }
.dr-settings .tm-field-copy { display: flex; flex: 1 1 140px; flex-direction: column; gap: 2px; min-width: 0; font-size: 12.5px; line-height: 18px; color: var(--dsw-alias-label-secondary) }
.dr-settings .tm-field-control { flex: none; max-width: 100% }
.dr-settings .tm-field-desc { font-size: 11.5px; line-height: 16px; color: var(--dsw-alias-label-tertiary); overflow-wrap: anywhere }
.dr-settings .tm-field-error { font-size: 11.5px; line-height: 16px; color: var(--dsw-alias-state-error-primary) }
.dr-settings .tm-node-raw-config { margin: 4px 0 0; overflow: auto; font-size: 11px }
.dr-settings .tm-pipeline-add { padding: 4px 0 }
@media (hover: hover) {
  .dr-settings .tm-node-toggle:hover .tm-node-chevron { color: var(--dsw-alias-label-primary) }
}
@media (prefers-reduced-motion: reduce) {
  .dr-settings .tm-node-chevron { transition: none }
}
@container (max-width: 440px) {
  .dr-settings .dr-mode [role=tab] { padding-inline: 6px; min-width: 0; overflow: hidden; text-overflow: ellipsis }
}
.dr-consent { margin: 0; padding-inline-start: 18px; display: grid; gap: 6px; font-size: 13px; line-height: 20px; color: var(--dsw-alias-label-secondary) }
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
        const response = await fetchBridge(url, { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(30000)]) })
        const data = await response.json()
        if (!response.ok || !isChoices(data?.models)) throw new Error()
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

function panel(ui: UI, voice: ReturnType<typeof registerVoice>) {
  const { Button, IconChevronDownOutlineRegular, IconEllipsisOutlineRegular, IconInfoOutlineRegular,
    IconPlusOutlineRegular, Input, Menu, Modal, SegmentedControl, Switch, Tooltip } = ui
  const LocalModelsDialog = createLocalModelsDialog(ui)
  const StepHandle = createStepHandle(ui)

  function Select({ label, value, items, disabled, onChange, placeholder, buttonRef }: {
    label: string, value: string, items: Choice[], disabled: boolean, onChange: (id: string) => void, placeholder: string,
    buttonRef?: Ref<HTMLButtonElement>
  }) {
    const [open, setOpen] = useState(false)
    const name = items.find(item => item.id === value)?.name || value || placeholder
    return <Menu portal align="end" autoFocus open={open && !disabled} selectedId={value} maxVisibleRows={9}
      items={items.map(item => ({ id: item.id, label: item.name || item.id }))} onClose={() => setOpen(false)}
      onSelect={id => { setOpen(false); if (value !== id && !disabled) onChange(id) }}
      anchor={<Button ref={buttonRef} size="sm" variant="outline" className="dr-select" aria-haspopup="menu" aria-expanded={open && !disabled}
        aria-label={`${label} · ${name}`} title={name} onClick={() => setOpen(!open)} disabled={disabled || !items.length}>
        <span>{name}</span><IconChevronDownOutlineRegular size={12} />
      </Button>} />
  }

  function LocalModelRow({ t, store, view, primary }: {
    t: Props['t']; store: SettingsStore; view: Extract<SettingsView, { kind: 'ready' }>; primary?: boolean
  }) {
    const [managing, setManaging] = useState(false)
    const select = useRef<HTMLButtonElement>(null)
    const trigger = useRef<HTMLButtonElement>(null)
    const retry = useRef<HTMLButtonElement>(null)
    const returning = useRef(false)
    const { saved, draft, modelRefresh } = view
    const local = resolveLocalTargetView(saved, primary ? draft.model : '')
    const locked = view.notice === 'conflict'
    const refresh = () => {
      returning.current = true
      setManaging(false)
      store.refreshModels()
    }
    useEffect(() => {
      if (!returning.current || managing || modelRefresh === 'loading') return
      returning.current = false
      // Modal restores its opener. Don't steal focus if the user moved on during the read.
      if (document.activeElement !== trigger.current && document.activeElement !== document.body) return
      const target = retry.current ?? select.current ?? trigger.current
      target?.focus({ preventScroll: true })
      target?.scrollIntoView({ block: 'nearest' })
    }, [managing, modelRefresh])

    const failure = locked ? 'conflict' : modelRefresh === 'failed' ? 'modelsFailed' : undefined
    const pending = primary && !draft.model && !locked
    const label = t(primary ? 'localModel' : 'local')
    return <>
      <KnobRow title={label} wrap="wide" role="group" aria-label={label}
        description={modelRefresh === 'loading' ? t('modelsLoading')
          : !primary ? t('extraLocalHint') : failure || local.kind !== 'needsDownload' ? undefined : t('localNeedsDownload')}
        feedback={failure ? { tone: 'alert', text: <span className="dr-status">{t(failure)}
          <Button ref={retry} size="sm" variant="outline" onClick={locked ? store.reload : refresh}>{t('retry')}</Button></span> }
          : local.kind === 'unsupported' ? { tone: 'alert', text: t('localUnsupported') }
          : local.missingSelection ? { tone: 'alert', text: t('missingModel') }
          : pending ? { text: t('localPending') } : undefined}
        control={<>
          {primary && local.kind === 'select' && <Select buttonRef={select} label={label} value={draft.model} items={local.models}
            placeholder={t('choose')} disabled={locked || !!modelRefresh} onChange={model => store.edit({ model,
              timeoutMs: saved.preferences.target !== 'local' && draft.timeoutMs === defaults.timeoutMs ? 15000 : draft.timeoutMs })} />}
          {local.kind !== 'unsupported' && <Button ref={trigger} size="sm" variant="outline" disabled={locked || !!view.saving}
            aria-haspopup="dialog" onClick={() => setManaging(true)}>{t('manageModels')}</Button>}
          {pending && <Button size="sm" variant="ghost" onClick={store.discard}>{t('cancel')}</Button>}
        </>} />
      {local.kind !== 'unsupported' && <LocalModelsDialog t={t} open={managing} onClose={refresh} onSettled={() => store.refresh(true)} />}
    </>
  }

  /** Seconds the user can type freely. The value is saved when editing ends. */
  function Wait({ value, disabled, id, describedBy, onChange }: {
    value: number; disabled: boolean; id: string; describedBy: string; onChange: (value: number) => void
  }) {
    const [text, setText] = useState<string>()
    const commit = () => {
      if (text === undefined) return
      setText(undefined)
      const seconds = parseNumberInput(WAIT, text)
      if (seconds !== undefined) onChange(Math.round(seconds * 1000))
    }
    return <Input type="number" inputMode="decimal" className="dr-number" id={id} value={text ?? value / 1000}
      disabled={disabled} min={WAIT.min} max={WAIT.max} step="any" aria-describedby={describedBy}
      onChange={e => setText(e.target.value)} onBlur={commit}
      onKeyDown={e => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) commit() }} />
  }

  const pipelinePrimitives: Partial<MorphismsPrimitives> = {
    ActionMenu: function ActionMenu({ kind, label, actions, onSelect }) {
      const [open, setOpen] = useState(false)
      const trigger = { 'aria-haspopup': 'menu', 'aria-expanded': open, onClick: () => setOpen(!open) } as const
      const items = kind === 'add' ? [...actions] : actions.filter(item => item.id !== 'up' && item.id !== 'down')
      return <>
        {kind === 'more' && <StepHandle menuLabel={label} />}
        <Menu portal align={kind === 'add' ? 'start' : 'end'} autoFocus open={open} items={items}
          onClose={() => setOpen(false)} onSelect={id => { setOpen(false); onSelect(id) }}
          anchor={kind === 'add'
            ? <Button size="sm" variant="outline" icon={<IconPlusOutlineRegular size={14} />} {...trigger}>{label}</Button>
            : <Button size="sm" variant="ghost" className="dr-more" aria-label={label} {...trigger}>
              <IconEllipsisOutlineRegular size={16} />
            </Button>} />
      </>
    },
    Button: ({ variant, disabled, onClick, children, ...rest }) => (
      <Button size="sm" variant={variant === 'primary' ? 'primary' : variant === 'ghost' ? 'ghost' : 'outline'}
        disabled={disabled} onClick={onClick} aria-label={rest['aria-label']} title={rest.title}>
        {children}
      </Button>
    ),
    Switch: ({ checked, disabled, onChange, label }) => (
      <Switch label={label ?? ''} checked={checked} disabled={disabled} onChange={onChange} />
    ),
    Input: ({ value, onChange, onCommit, placeholder, disabled, type, id, min, max, ...rest }) => (
      <Input id={id} type={type} className={type === 'number' ? 'dr-number' : undefined} value={value} min={min} max={max}
        placeholder={placeholder} disabled={disabled} aria-label={rest['aria-label']}
        onChange={e => onChange(e.target.value)} onBlur={onCommit}
        onKeyDown={e => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) onCommit?.() }} />
    ),
    Select: ({ value, options, onChange, disabled, placeholder, ...rest }) => (
      <Select label={rest['aria-label'] ?? ''} value={value} disabled={Boolean(disabled)}
        placeholder={placeholder ?? ''} onChange={onChange}
        items={options.map(opt => ({ id: opt.value, name: opt.label }))} />
    ),
    // Every step here rewrites or validates text, which its name already says. Where it runs is what matters.
    Badge: ({ tone = 'neutral', children }) => (
      tone === 'neutral' ? null : <span className="tm-badge" data-tone={tone}>{children}</span>
    ),
  }

  return function PreferencesPanel({ t, language, store: externalStore }: Props) {
    const connected = useSyncExternalStore(voice.subscribe, voice.read)
    const id = useId()
    const [defaultStore] = useState(createSettingsStore)
    const store = externalStore ?? defaultStore
    const view = useSyncExternalStore(store.subscribe, store.read)
    useEffect(() => externalStore ? undefined : defaultStore.open(), [externalStore, defaultStore])

    const shown = view.kind === 'ready' ? view.draft : undefined
    const usesLlm = Boolean(shown && usesPrimaryModel(shown))
    const usingDSH = usesLlm && shown?.target === 'provider'
    const provider = view.kind === 'ready' && usingDSH && view.saved.providers.some(p => p.id === view.draft.provider)
      ? view.draft.provider : ''
    const { catalog, failed, retry } = useModels(provider)
    const reload = <Button size="sm" variant="outline" onClick={store.reload}>{t('retry')}</Button>
    if (view.kind !== 'ready') {
      const loading = view.kind === 'loading'
      return <KnobsPanel scope={scope} heading={t('title')} keepHeadingInAggregate headingAction={loading ? undefined : reload}
        feedback={{ tone: loading ? 'status' : 'alert', text: t(view.kind) }} />
    }

    const { saved, draft, notice } = view
    const original = saved.preferences
    const { edit } = store
    const locked = notice === 'conflict'
    const hasPass = hasActiveRewrite(draft)
    const local = usesLlm && draft.target === 'local'
    const spec = resolvePipeline(draft)
    const changePipeline = (pipeline: PipelineSpec) => edit({ pipeline })
    const ready = new Set(saved.localModels.map(item => item.id))
    const hasModel = usesLlm || activeLocalModels(draft).length > 0
    const repeated = duplicateLocal(draft)
    const restoringPrimary = draft.mode === 'raw' && primaryModelIndex(draft) >= 0
    const localMissing = restoringPrimary && draft.target === 'local' && resolveLocalTargetView(saved, draft.model).missingSelection
    const validModel = Boolean(catalog?.models.some(item => item.id === draft.model))
    const issue = !saved.providers.length ? 'needsProvider' : failed ? 'modelsFailed' : !provider ? draft.provider ? 'missingProvider' : undefined
      : !catalog ? 'modelsLoading' : !catalog.models.length ? 'noModels' : draft.model && !validModel ? 'missingModel' : undefined
    const unsent = needsConsent(original, draft) && !view.saving
    const asking = unsent && valid(draft) && validModel
    const sent = disclosures(draft)
    const cancel = <Button size="sm" variant="outline" onClick={store.discard}>{t('cancel')}</Button>
    const status = (text: string, action?: typeof cancel) => action ? <span className="dr-status"><span>{text}</span>{action}</span> : text
    const conflictInLocalRow = locked && draft.mode !== 'raw' && (local || saved.localSupported)
    const feedback = notice && !conflictInLocalRow ? { tone: 'alert' as const, text: status(t(notice), locked ? reload : undefined) }
      : hasPass && unsent ? { text: status(t('pending'), cancel) }
        : !connected ? { text: t('offline') } : undefined

    return <div className="dr-settings" aria-busy={Boolean(view.saving)}>
      <KnobsPanel scope={scope} heading={t('postProcessTitle')} keepHeadingInAggregate styles={styles}>
        <KnobRow title={t('smartOmit')} description={t('smartOmitDesc')} descriptionId={`${id}-omit`}
          indicator={<Tooltip label={t('smartOmitHelp')} side="top" portal maxWidth={320}>
            <button type="button" className="dr-help" aria-label={`${t('smartOmit')} · ${t('smartOmitHelpLabel')}`}>
              <IconInfoOutlineRegular size={14} />
            </button>
          </Tooltip>}
          onTitleClick={locked ? undefined : () => edit({ smartOmitPeriod: !draft.smartOmitPeriod })}
          control={<Switch label={t('smartOmit')} describedBy={`${id}-omit`} checked={draft.smartOmitPeriod} disabled={locked}
            onChange={smartOmitPeriod => edit({ smartOmitPeriod })} />} />
        <KnobRow title={t('separator')} description={t('separatorDesc')} wrap="wide"
          control={<SegmentedControl<Preferences['sentenceSeparator']> id={`${id}-sep`} className="dr-mode"
            label={t('separator')} disabled={locked} value={draft.sentenceSeparator}
            options={(['inline', 'newline'] as const).map(value => ({
              value, label: t(value === 'inline' ? 'sepInline' : 'sepNewline'),
            }))}
            onChange={sentenceSeparator => edit({ sentenceSeparator })} />} />
      </KnobsPanel>
      <KnobsPanel scope={scope}>
        <KnobRow title={t('title')} wrap="wide" feedback={feedback}
          description={t(draft.mode === 'auto' ? 'detail' : draft.mode === 'manual' ? 'manualDetail' : 'rawHint')}
          control={<SegmentedControl id={id} className="dr-mode" label={t('title')} disabled={locked} value={draft.mode}
            options={(['raw', 'manual', 'auto'] as const).map(value => ({ value, label: t(value) }))}
            onChange={mode => edit(mode === 'raw' ? { ...original, mode }
              : localMissing ? { mode, model: '' }
              : restoringPrimary && draft.target === 'apple' && !saved.appleAvailable
                ? { mode, target: 'provider' } : { mode })} />} />
      </KnobsPanel>
      {draft.mode !== 'raw' && <KnobsPanel scope={scope} heading={t('pipeline')} keepHeadingInAggregate
        feedback={!hasPass ? { tone: 'alert', text: status(t('noActivePass'), cancel) }
          : repeated ? { tone: 'alert', text: status(t('duplicateLocal'), cancel) }
          : !hasModel ? { tone: 'status', text: t('localOnlyHint') } : undefined}>
        <KnobItem>
          <p className="dr-note">{t('pipelineHint')}</p>
          {local && <p className="dr-note">{t('extraLocalHint')}</p>}
          <StepOrder.Provider value={{ spec, hint: t('reorderStep'), onChange: changePipeline }}>
            <MorphismsPrimitivesProvider primitives={pipelinePrimitives}>
              <PipelineEditor spec={spec} registry={createDictationRegistry(undefined, t, { spec, ready, primary: local ? draft.model : undefined })} readOnly={locked}
                messages={pipelineMessages(language)} onChange={changePipeline} />
            </MorphismsPrimitivesProvider>
          </StepOrder.Provider>
        </KnobItem>
        {!local && saved.localSupported && <LocalModelRow t={t} view={view} store={store} />}
      </KnobsPanel>}
      {hasModel && <KnobsPanel scope={scope} heading={t('llmPolish')} keepHeadingInAggregate>
        {usesLlm && <KnobRow title={t('runsOn')} wrap="wide" description={t(local ? 'localHint' : usingDSH ? 'privacy' : appleHintKey(saved))}
          control={<SegmentedControl<Preferences['target']> id={`${id}-target`} className="dr-mode" label={t('runsOn')} disabled={locked} value={draft.target}
            options={[...(saved.macHost ? [{ value: 'apple' as const, label: t('apple'), disabled: !saved.appleAvailable && draft.target !== 'apple',
              title: saved.appleAvailable ? undefined : t(appleHintKey(saved)) }] : []),
              { value: 'local' as const, label: t('local') },
              { value: 'provider', label: t('provider') }]} onChange={target => {
                edit({ target, ...((local || target === 'local') && { provider: '', model: '' }) })
                if (target === 'local') store.refresh()
              }} />} />}
        {local && <LocalModelRow t={t} view={view} store={store} primary />}
        {usingDSH && <KnobRow title={t('service')} wrap="wide"
          control={<Select label={t('service')} value={draft.provider} placeholder={t('choose')} items={saved.providers}
            disabled={locked} onChange={provider => edit({ provider, model: '' })} />} />}
        {usingDSH && <KnobRow title={t('model')} wrap="wide" feedback={issue ? { tone: issue === 'modelsLoading' ? 'status' : 'alert', text: t(issue) } : undefined}
          control={<><Select label={t('model')} value={draft.model} placeholder={t('choose')} items={catalog?.models ?? []}
            disabled={locked || !catalog} onChange={model => edit({ model })} />
            {(failed || catalog?.models.length === 0) && <Button size="sm" variant="outline" disabled={locked} onClick={retry}>{t('retry')}</Button>}</>} />}
        {acceptsReferences(draft) && referenceOptions.map(({ field, label, hint }) => (
          <KnobRow key={field} title={t(label)} description={t(hint)} descriptionId={`${id}-${label}`}
            onTitleClick={locked ? undefined : () => edit({ [field]: !draft[field] })}
            control={<Switch label={t(label)} describedBy={`${id}-${label}`} checked={draft[field]} disabled={locked}
              onChange={checked => edit({ [field]: checked })} />} />
        ))}
        <KnobRow title={t('chunkModel')} description={t('chunkModelDesc')} descriptionId={`${id}-chunk`}
          onTitleClick={locked ? undefined : () => edit({ chunkModel: !draft.chunkModel })}
          control={<Switch label={t('chunkModel')} describedBy={`${id}-chunk`} checked={draft.chunkModel} disabled={locked}
            onChange={chunkModel => edit({ chunkModel })} />} />
        <KnobRow title={t('timeout')} titleFor={`${id}-time`} description={t('range')} descriptionId={`${id}-range`}
          control={<span className={KNOBS_INPUT_GROUP_CLASS}>
            <Wait value={draft.timeoutMs} id={`${id}-time`} describedBy={`${id}-range`} disabled={locked}
              onChange={timeoutMs => edit({ timeoutMs })} />
            <span className="dr-unit">{t('seconds')}</span>
          </span>} />
      </KnobsPanel>}
      <Modal open={asking} onClose={store.discard} title={t('confirmTitle')} closeLabel={t('cancel')}
        description={t(sent.statement, { provider: draft.provider, model: draft.model })}
        footer={<>
          <Button variant="outline" onClick={store.discard}>{t('cancel')}</Button>
          <Button variant="primary" onClick={store.agree}>{t('agree')}</Button>
        </>}>
        <ul className="dr-consent">
          {sent.details.map(key => <li key={key}>{t(key)}</li>)}
        </ul>
      </Modal>
    </div>
  }
}

export function createSettings(ui?: UI, voice?: ReturnType<typeof registerVoice>) {
  return ui && voice ? panel(ui, voice) : ({ t }: Props) => <p role="alert">{t('incompatible')}</p>
}

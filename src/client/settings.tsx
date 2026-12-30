import { useEffect, useId, useRef, useState, useSyncExternalStore, type Ref } from 'react'
import { fetchBridge } from '@miorin/dsh-http-bridge/client'
import type { registerVoice } from './voice.js'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'
import { KnobItem, KnobRow, KnobsPanel, KNOBS_INPUT_GROUP_CLASS } from '@miorin/dsh-plugin-knobs-ui'
import { parseNumberInput, type PipelineSpec } from '@miorin/text-morphisms/core'
import { createLocalModelsDialog } from './local-models.js'
import { createStepHandle, StepOrder } from './step-order.js'
import {
  activeModels, createDictationRegistry, hasActiveRewrite, isModel, LIGHT_WHISPER_ID,
  type ModelConfig, type PipelineNodeSpec,
} from '../lib/pipeline.js'
import { pipelineMessages } from './pipeline-messages.js'
import {
  acceptsReferences, consentRequests, defaults, disclosures, modelName, resolveLocalTargetView, sameModelTarget,
  type Choice, type Preferences, type Settings,
} from '../lib/preferences.js'
import { createSettingsStore, isChoices, readyToSave, type SettingsStore, type SettingsView } from '../lib/settings-store.js'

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

type Ready = Extract<SettingsView, { kind: 'ready' }>
type EditorProps = { t: Props['t']; store: SettingsStore; view: Ready }
type ModelProps = EditorProps & { config: ModelConfig; edit: (patch: Partial<ModelConfig>) => void; cancel: () => void }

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
.dr-settings .dr-select { max-width: min(248px, 100cqi, 100%) }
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
.dr-settings .tm-node-header { position: relative; display: grid; grid-template-columns: minmax(12px, auto) minmax(0, 1fr) auto; gap: 0 8px }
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
.dr-settings .tm-node-toggle[aria-expanded="false"] .tm-node-chevron { transform: rotate(-90deg) }
.dr-settings .tm-node-desc { font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-tertiary); overflow-wrap: anywhere }
.dr-settings .tm-node-actions { display: flex; align-items: center; gap: 8px }
.dr-settings .tm-badge { overflow-wrap: anywhere; font-size: 11px; line-height: 16px; font-weight: 400; color: var(--dsw-alias-label-tertiary) }
.dr-settings .tm-node-config { container-type: inline-size; margin: 12px 0 0 48px; min-width: 0 }
.dr-settings .tm-node-config .knobs-row { padding-block: 8px }
.dr-settings .tm-node-toggle { overflow-wrap: anywhere }
.dr-settings .tm-node-config .dr-mode { max-width: 100% }
.dr-consent-step { overflow-wrap: anywhere; margin: 0 0 12px; font-size: 13px; line-height: 20px }
.dr-settings .tm-pipeline-add { padding: 4px 0 }
@media (hover: hover) {
  .dr-settings .tm-node-toggle:hover .tm-node-chevron { color: var(--dsw-alias-label-primary) }
}
@media (prefers-reduced-motion: reduce) {
  .dr-settings .tm-node-chevron { transition: none }
}
@container (max-width: 440px) {
  .dr-settings .tm-node-config { margin-inline-start: 0 }
  .dr-settings .dr-mode [role=tab] { padding-inline: 6px; min-width: 0; overflow: hidden; text-overflow: ellipsis }
}
.dr-consent { margin: 0; padding-inline-start: 18px; display: grid; gap: 6px; font-size: 13px; line-height: 20px; color: var(--dsw-alias-label-secondary) }
`
/** One catalog request per selected provider, shared across steps, even when collapsed. */
function useCatalogs(view: SettingsView) {
  const [catalogs, setCatalogs] = useState(new Map<string, Choice[] | 'failed'>())
  const loading = useRef(new Map<string, AbortController>())
  useEffect(() => () => {
    for (const request of loading.current.values()) request.abort()
    loading.current.clear()
  }, [])
  useEffect(() => {
    const selected = new Set(view.kind === 'ready' ? activeModels(view.draft).flatMap(({ config }) =>
      config.target === 'provider' && view.saved.providers.some(p => p.id === config.provider) ? [config.provider] : []) : [])
    if ([...catalogs.keys()].some(provider => !selected.has(provider))) {
      setCatalogs(prev => new Map([...prev].filter(([provider]) => selected.has(provider))))
    }
    for (const [provider, controller] of loading.current) {
      if (!selected.has(provider)) {
        controller.abort()
        loading.current.delete(provider)
      }
    }
    for (const provider of selected) {
      if (catalogs.has(provider) || loading.current.has(provider)) continue
      const controller = new AbortController()
      loading.current.set(provider, controller)
      const url = new URL('api/dictation-refine/models', document.baseURI)
      url.searchParams.set('provider', provider)
      const finish = (result: Choice[] | 'failed') => {
        if (controller.signal.aborted) return
        loading.current.delete(provider)
        setCatalogs(prev => new Map(prev).set(provider, result))
      }
      void fetchBridge(url, { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(30000)]) })
        .then(async response => {
          const data = await response.json()
          finish(response.ok && isChoices(data?.models) ? data.models : 'failed')
        }).catch(() => finish('failed'))
    }
  }, [view, catalogs])
  return { catalogs, retry(provider: string) {
    setCatalogs(prev => { const next = new Map(prev); next.delete(provider); return next })
  } }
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

  function LocalModelRow({ t, store, view, config, edit, cancel }: ModelProps) {
    const [managing, setManaging] = useState(false)
    const select = useRef<HTMLButtonElement>(null)
    const trigger = useRef<HTMLButtonElement>(null)
    const retry = useRef<HTMLButtonElement>(null)
    const returning = useRef(false)
    const { saved, modelRefresh } = view
    const local = resolveLocalTargetView(saved, config.model)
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

    const failure = modelRefresh === 'failed' ? 'modelsFailed' : undefined
    const pending = !config.model && !locked
    const label = t('localModel')
    return <>
      <KnobRow title={label} wrap="wide" role="group" aria-label={label}
        description={modelRefresh === 'loading' ? t('modelsLoading')
          : failure || local.kind !== 'needsDownload' ? undefined : t('localNeedsDownload')}
        feedback={failure ? { tone: 'alert', text: <span className="dr-status">{t(failure)}
          <Button ref={retry} size="sm" variant="outline" onClick={refresh} disabled={locked}>{t('retry')}</Button></span> }
          : local.kind === 'unsupported' ? { tone: 'alert', text: t('localUnsupported') }
          : local.missingSelection ? { tone: 'alert', text: t('missingModel') }
          : pending ? { text: t('localPending') } : undefined}
        control={<>
          {local.kind === 'select' && <Select buttonRef={select} label={label} value={config.model} items={local.models}
            placeholder={t('choose')} disabled={locked || !!modelRefresh} onChange={model => edit({ model })} />}
          {local.kind !== 'unsupported' && <Button ref={trigger} size="sm" variant="outline" disabled={locked || !!view.saving}
            aria-haspopup="dialog" onClick={() => setManaging(true)}>{t('manageModels')}</Button>}
          {pending && <Button size="sm" variant="ghost" onClick={cancel}>{t('cancel')}</Button>}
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

  function ModelFields({ data, ...props }: ModelProps & { data: ReturnType<typeof useCatalogs> }) {
    const id = useId()
    const { config, edit, t, view, store } = props
    const { saved } = view
    const locked = view.notice === 'conflict'
    const local = config.target === 'local'
    const usingDSH = config.target === 'provider'
    const provider = saved.providers.some(p => p.id === config.provider) ? config.provider : ''
    const entry = data.catalogs.get(provider)
    const models = Array.isArray(entry) ? entry : undefined
    const issue = !saved.providers.length ? 'needsProvider' : entry === 'failed' ? 'modelsFailed'
      : !provider ? config.provider ? 'missingProvider' : undefined : !models ? 'modelsLoading'
      : !models.length ? 'noModels' : config.model && !models.some(m => m.id === config.model) ? 'missingModel' : undefined
    return <>
      <KnobRow title={t('runsOn')} wrap="wide" description={t(local ? 'localHint' : usingDSH ? 'privacy' : appleHintKey(saved))}
        control={<SegmentedControl<ModelConfig['target']> id={`${id}-target`} className="dr-mode" label={t('runsOn')} disabled={locked} value={config.target}
          options={[...(saved.macHost || config.target === 'apple' ? [{ value: 'apple' as const, label: t('apple'), disabled: !saved.appleAvailable,
            title: saved.appleAvailable ? undefined : t(appleHintKey(saved)) }] : []),
            { value: 'local' as const, label: t('local') }, { value: 'provider', label: t('provider') }]}
          onChange={target => {
            if (target === config.target) return
            edit({ target, provider: '', model: '' })
            if (target === 'local') store.refresh()
          }} />} />
      {local && <LocalModelRow {...props} />}
      {usingDSH && <KnobRow title={t('service')} wrap="wide"
        control={<Select label={t('service')} value={config.provider} placeholder={t('choose')} items={saved.providers}
          disabled={locked} onChange={provider => edit({ provider, model: '' })} />} />}
      {usingDSH && <KnobRow title={t('model')} wrap="wide" feedback={issue ? { tone: issue === 'modelsLoading' ? 'status' : 'alert', text: t(issue) } : undefined}
        control={<><Select label={t('model')} value={config.model} placeholder={t('choose')} items={models ?? []}
          disabled={locked || !models} onChange={model => edit({ model })} />
          {(entry === 'failed' || models?.length === 0) && <Button size="sm" variant="outline" disabled={locked} onClick={() => data.retry(provider)}>{t('retry')}</Button>}</>} />}
      {(config.target === 'apple' || config.model) && acceptsReferences(config) && referenceOptions.map(({ field, label, hint }) => (
        <KnobRow key={field} title={t(label)} description={t(hint)} descriptionId={`${id}-${label}`}
          onTitleClick={locked ? undefined : () => edit({ [field]: !config[field] })}
          control={<Switch label={t(label)} describedBy={`${id}-${label}`} checked={config[field]} disabled={locked}
            onChange={checked => edit({ [field]: checked })} />} />
      ))}
      <KnobRow title={t('chunkModel')} description={t('chunkModelDesc')} descriptionId={`${id}-chunk`}
        onTitleClick={locked ? undefined : () => edit({ chunkModel: !config.chunkModel })}
        control={<Switch label={t('chunkModel')} describedBy={`${id}-chunk`} checked={config.chunkModel} disabled={locked}
          onChange={chunkModel => edit({ chunkModel })} />} />
    </>
  }

  function Step({ node, index, label, description, messages, data, ...props }: EditorProps & {
    node: PipelineNodeSpec; index: number; label: string; description?: string
    messages: ReturnType<typeof pipelineMessages>; data: ReturnType<typeof useCatalogs>
  }) {
    const { t, store, view } = props
    const { draft } = view
    const { nodes } = draft.pipeline
    const locked = view.notice === 'conflict'
    const [open, setOpen] = useState(false)
    const [collapsed, setCollapsed] = useState(false)
    const id = useId()
    const config = isModel(node) ? node.config : undefined
    const expanded = config && node.enabled && !collapsed
    const title = config && modelName(config.model || config.target === 'apple' ? config : { ...config, model: t('choose') }, t('apple'))
    const name = `${label} · ${index + 1}${title ? ` · ${title}` : ''}`
    const update = (next: PipelineNodeSpec, timeoutMs = draft.timeoutMs) => store.edit({ timeoutMs,
      pipeline: { version: 1, nodes: nodes.map(item => item.id === node.id ? next : item) } })
    const remove = () => store.edit({ pipeline: { version: 1, nodes: nodes.filter(item => item.id !== node.id) } })
    const cancel = () => {
      const previous = (view.saving ?? view.saved.preferences).pipeline.nodes.find(item => item.id === node.id)
      if (previous) update(previous)
      else remove()
    }
    return <li className="tm-node-card" data-node-id={node.id} data-morphism-id={node.morphismId} data-enabled={node.enabled}>
      <div className="tm-node-header">
        <span className="tm-node-order">{index + 1}</span>
        <div className="tm-node-copy">
          <div className="tm-node-title">
            {config && node.enabled ? <button type="button" className="tm-node-toggle" aria-label={name} aria-expanded={expanded}
              aria-controls={expanded ? id : undefined} onClick={() => setCollapsed(!collapsed)}>
              {label}<span className="tm-node-chevron"><IconChevronDownOutlineRegular size={12} /></span>
            </button> : <span>{label}</span>}
            <span className="tm-badge">{title ?? messages.execLocal}</span>
          </div>
          {(!config || expanded) && <small className="tm-node-desc">{config?.target === 'local' && config.model === LIGHT_WHISPER_ID ? t('lightWhisper') : description}</small>}
        </div>
        <div className="tm-node-actions">
          {!locked && <><StepHandle name={name} />
            <Menu portal align="end" autoFocus open={open} items={[{ id: 'remove', label: messages.remove, danger: true }]}
              onClose={() => setOpen(false)} onSelect={remove}
              anchor={<Button size="sm" variant="ghost" className="dr-more" aria-label={`${messages.moreActions}: ${name}`}
                aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)}><IconEllipsisOutlineRegular size={16} /></Button>} />
          </>}
          <Switch label={`${messages.enabled}: ${name}`} checked={node.enabled} disabled={locked}
            onChange={enabled => { setCollapsed(false); update({ ...node, enabled }) }} />
        </div>
      </div>
      {config && expanded && <div className="tm-node-config" id={id}>
        <ModelFields {...props} data={data} config={config} cancel={cancel} edit={patch => {
          const next = { ...config, ...patch }
          if (!sameModelTarget(config, next)) next.terms = next.useExamples = false
          const firstLocal = next.target === 'local' && !!next.model && !config.model
            && !activeModels(view.saved.preferences).some(item => item.config.target === 'local')
          update({ ...node, config: next }, firstLocal && draft.timeoutMs === defaults.timeoutMs ? 15000 : draft.timeoutMs)
        }} />
      </div>}
    </li>
  }

  function Steps({ language, data, ...props }: EditorProps & { language?: string; data: ReturnType<typeof useCatalogs> }) {
    const { store, t, view } = props
    const spec = view.draft.pipeline
    const messages = pipelineMessages(language)
    const registry = createDictationRegistry(undefined, t)
    const [open, setOpen] = useState(false)
    const onChange = (pipeline: PipelineSpec) => store.edit({ pipeline })
    return <StepOrder.Provider value={{ spec, hint: t('reorderStep'), onChange }}>
      {spec.nodes.length ? <ol className="tm-pipeline-track" role="list">
        {spec.nodes.map((node, index) => {
          const def = registry.get(node.morphismId)!
          return <Step key={node.id} {...props} node={node} index={index} label={def.label} description={def.description} messages={messages} data={data} />
        })}
      </ol> : <p className="dr-note">{messages.emptyPipeline}</p>}
      {view.notice !== 'conflict' && <div className="tm-pipeline-add">
        <Menu portal align="start" autoFocus open={open} items={registry.list().map(({ id, label }) => ({ id, label }))}
          onClose={() => setOpen(false)} onSelect={morphismId => {
            setOpen(false)
            const def = registry.get(morphismId)
            if (!def) return
            const id = `${morphismId}-${crypto.getRandomValues(new Uint32Array(3)).join('-')}`
            onChange({ version: 1, nodes: [...spec.nodes, { id, morphismId, enabled: true, config: { ...def.defaultConfig } }] })
          }} anchor={<Button size="sm" variant="outline" icon={<IconPlusOutlineRegular size={14} />}
            aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)}>{messages.addMorphism}</Button>} />
      </div>}
    </StepOrder.Provider>
  }

  return function PreferencesPanel({ t, language, store: externalStore }: Props) {
    const connected = useSyncExternalStore(voice.subscribe, voice.read)
    const id = useId()
    const [defaultStore] = useState(createSettingsStore)
    const store = externalStore ?? defaultStore
    const view = useSyncExternalStore(store.subscribe, store.read)
    useEffect(() => externalStore ? undefined : defaultStore.open(), [externalStore, defaultStore])

    const data = useCatalogs(view)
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
    const hasPass = draft.dictationCorrections !== false || hasActiveRewrite(draft)
    const hasModel = activeModels(draft).length > 0
    const requests = consentRequests(original, draft)
    const unsent = requests.length > 0 && !view.saving && !locked
    const asking = unsent && readyToSave(view) && requests.every(({ config }) => {
      const catalog = data.catalogs.get(config.provider)
      return Array.isArray(catalog) && catalog.some(item => item.id === config.model)
    })
    const cancel = <Button size="sm" variant="outline" onClick={store.discard}>{t('cancel')}</Button>
    const status = (text: string, action?: typeof cancel) => action ? <span className="dr-status"><span>{text}</span>{action}</span> : text
    const feedback = notice ? { tone: 'alert' as const, text: status(t(notice), locked ? reload : undefined) }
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
            onChange={mode => edit(mode === 'raw' ? { ...original, mode } : { mode })} />} />
      </KnobsPanel>
      {draft.mode !== 'raw' && <KnobsPanel scope={scope} heading={t('pipeline')} keepHeadingInAggregate
        feedback={!hasPass ? { tone: 'alert', text: status(t('noActivePass'), cancel) }
          : !hasModel ? { tone: 'status', text: t('localOnlyHint') } : undefined}>
        <KnobRow title={t('dictationCorrections')} description={t('dictationCorrectionsDesc')} descriptionId={`${id}-corrections`}
          onTitleClick={locked ? undefined : () => edit({ dictationCorrections: draft.dictationCorrections === false })}
          control={<Switch label={t('dictationCorrections')} describedBy={`${id}-corrections`}
            checked={draft.dictationCorrections !== false} disabled={locked}
            onChange={dictationCorrections => edit({ dictationCorrections })} />} />
        <KnobItem>
          <p className="dr-note">{t('pipelineHint')}</p>
          <Steps t={t} store={store} view={view} data={data} language={language} />
        </KnobItem>
        {hasModel && <KnobRow title={t('timeout')} titleFor={`${id}-time`} description={t('range')} descriptionId={`${id}-range`}
          control={<span className={KNOBS_INPUT_GROUP_CLASS}>
            <Wait value={draft.timeoutMs} id={`${id}-time`} describedBy={`${id}-range`} disabled={locked}
              onChange={timeoutMs => edit({ timeoutMs })} />
            <span className="dr-unit">{t('seconds')}</span>
          </span>} />}
      </KnobsPanel>}
      <Modal open={asking} onClose={store.discard} title={t('confirmTitle')} closeLabel={t('cancel')}
        footer={<>
          <Button variant="outline" onClick={store.discard}>{t('cancel')}</Button>
          <Button variant="primary" onClick={store.agree}>{t('agree')}</Button>
        </>}>
        {requests.map(node => {
          const sent = disclosures(draft, node)
          return <div key={node.id} className="dr-consent-step">
            <strong>{draft.pipeline.nodes.indexOf(node) + 1} · {t('llmPolish')}</strong>
            <p>{t(sent.statement, { provider: node.config.provider, model: node.config.model })}</p>
            <ul className="dr-consent">{sent.details.map(key => <li key={key}>{t(key)}</li>)}</ul>
          </div>
        })}
      </Modal>
    </div>
  }
}

export function createSettings(ui?: UI, voice?: ReturnType<typeof registerVoice>) {
  return ui && voice ? panel(ui, voice) : ({ t }: Props) => <p role="alert">{t('incompatible')}</p>
}

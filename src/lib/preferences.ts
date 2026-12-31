import {
  activeModels, DEFAULT_PIPELINE, hasActiveRewrite, isModel, isValidPipelineSpec,
  LIGHT_WHISPER_ID, LOCAL_MODEL_NAMES, migrateLegacyPipeline, migrateModelSteps,
  type ModelConfig, type ModelNode, type MorphismRegistry, type PipelineSpec,
} from './pipeline.js'

export type SentenceSeparator = 'inline' | 'newline'

export interface Preferences {
  mode: 'raw' | 'manual' | 'auto'
  timeoutMs: number
  smartOmitPeriod: boolean
  dictationCorrections?: boolean
  sentenceSeparator: SentenceSeparator
  pipeline: PipelineSpec
}

export const APPLE_REASONS = [
  'unsupportedOS',
  'noToolchain',
  'deviceNotEligible',
  'notEnabled',
  'modelNotReady',
  'unavailable',
] as const
export type AppleReason = (typeof APPLE_REASONS)[number]

export function isAppleReason(value: unknown): value is AppleReason {
  return typeof value === 'string' && (APPLE_REASONS as readonly string[]).includes(value)
}

export interface Plan { preferences: Preferences; revision: number }
export interface Choice { id: string; name: string }
export interface Settings extends Plan {
  macHost: boolean
  appleAvailable: boolean
  appleReason?: AppleReason
  providers: Choice[]
  localSupported: boolean
  localModels: Choice[]
}

export type LocalTargetView =
  | {
      readonly kind: 'unsupported'
      readonly missingSelection: boolean
    }
  | {
      readonly kind: 'needsDownload'
      readonly missingSelection: boolean
    }
  | {
      readonly kind: 'select'
      readonly models: Choice[]
      readonly missingSelection: boolean
    }

export function resolveLocalTargetView(
  saved: Pick<Settings, 'localSupported' | 'localModels'>,
  selectedModel: string,
): LocalTargetView {
  if (!saved.localSupported) {
    return { kind: 'unsupported', missingSelection: Boolean(selectedModel) }
  }
  if (saved.localModels.length === 0) {
    return { kind: 'needsDownload', missingSelection: Boolean(selectedModel) }
  }
  return {
    kind: 'select',
    models: saved.localModels,
    missingSelection: Boolean(selectedModel) && !saved.localModels.some(m => m.id === selectedModel),
  }
}

export const defaults: Preferences = {
  mode: 'raw', timeoutMs: 3000, smartOmitPeriod: false, sentenceSeparator: 'inline', pipeline: DEFAULT_PIPELINE,
}

export function modelName({ target, provider, model }: ModelConfig, apple: string) {
  if (target === 'apple') return apple
  if (target === 'local') return Object.hasOwn(LOCAL_MODEL_NAMES, model) ? LOCAL_MODEL_NAMES[model] : model
  return [provider, model].filter(Boolean).join(' / ')
}

// Sessionless editors consume this contract, never the persisted preference format.
export function editorPlan({ revision, preferences }: Plan) {
  const { mode, smartOmitPeriod, sentenceSeparator, timeoutMs, pipeline } = preferences
  const postProcess = { smartOmitPeriod, sentenceSeparator }
  // Personal dictation corrections alone need a workspace or session.
  if (mode === 'raw' || !hasActiveRewrite(preferences)) return { version: 1, postProcess, refinement: null }
  const models = activeModels(preferences)
  const model = (models.length
    ? models.map(node => modelName(node.config, 'Apple Intelligence'))
    : pipeline.nodes.filter(node => node.enabled).map(node => node.morphismId)).join(' → ')
  return { version: 1, postProcess, refinement: {
    revision, automatic: mode === 'auto', timeoutMs, model, termsEnabled: models.some(node => node.config.terms),
  } }
}

export function displayNames(prefs: Preferences, registry: MorphismRegistry, apple: string) {
  const enabled = prefs.pipeline.nodes.filter(node => node.enabled)
  const models = enabled.filter(isModel)
  const titles = new Map<string, string>()
  for (const [index, node] of prefs.pipeline.nodes.entries()) {
    if (!node.enabled) continue
    const name = isModel(node) ? modelName(node.config, apple) : registry.get(node.morphismId)!.label
    titles.set(node.morphismId, name)
    titles.set(`step:${node.id}`, `${index + 1} · ${name}`)
  }
  const model = (models.length ? models : enabled).map(node => isModel(node)
    ? modelName(node.config, apple) : titles.get(node.morphismId)).join(' → ')
  return { model, stepTitle: (id: string) => titles.get(id) ?? id }
}

export function acceptsReferences(config: ModelConfig): boolean {
  return config.target !== 'local' || config.model !== LIGHT_WHISPER_ID
}

export function validTimeout(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 500 && value <= 15000
}

function identifier(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 256 && !/[\u0000-\u001f\u007f]/u.test(value) && value.trim() === value
}

function validModel(config: ModelConfig, active: boolean) {
  const { target, provider, model, terms, useExamples } = config
  if (!identifier(provider) || !identifier(model) || (!acceptsReferences(config) && (terms || useExamples))) return false
  switch (target) {
    case 'apple': return !provider && !model
    case 'local': return !provider && (!active || !!model)
    case 'provider': return !active || !!(provider && model)
  }
}

export function valid(value: unknown): value is Preferences {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const { mode, timeoutMs, smartOmitPeriod, sentenceSeparator, pipeline, dictationCorrections, ...extra } = value as Partial<Preferences>
  if (Object.keys(extra).length || ('dictationCorrections' in value && typeof dictationCorrections !== 'boolean')) return false
  return (mode === 'raw' || mode === 'manual' || mode === 'auto') && validTimeout(timeoutMs)
    && typeof smartOmitPeriod === 'boolean' && (sentenceSeparator === 'inline' || sentenceSeparator === 'newline')
    && isValidPipelineSpec(pipeline) && (mode === 'raw' || dictationCorrections !== false || hasActiveRewrite({ pipeline }))
    && pipeline.nodes.every(node => !isModel(node) || validModel(node.config, mode !== 'raw' && node.enabled))
}

export function isPlan(value: unknown): value is Plan {
  const plan = value as Partial<Plan> | null
  return typeof plan?.revision === 'number' && Number.isSafeInteger(plan.revision) && plan.revision >= 0 && valid(plan.preferences)
}

export function readPlan(value: unknown): Plan | undefined {
  return isPlan(value) ? { revision: value.revision, preferences: value.preferences } : undefined
}

export function sameModelTarget(a: ModelConfig, b: ModelConfig) {
  return a.target === b.target && a.provider === b.provider && a.model === b.model
}

/** Keep an unavailable selection visible for repair when re-enabling a saved pipeline. */
export function availableTargets(saved: Preferences, next: Preferences, appleAvailable: boolean, localModels: Choice[]) {
  const priorApple = new Set(activeModels(saved).filter(node => node.config.target === 'apple').map(node => node.id))
  return activeModels(next).every(({ id, config }) => {
    switch (config.target) {
      case 'local': return localModels.some(item => item.id === config.model)
      case 'apple': return appleAvailable || (priorApple.has(id) && (next.mode !== 'auto' || saved.mode === 'auto'))
      case 'provider': return true // The provider catalog is checked when requesting consent.
    }
  })
}

/** Match by stable node id so moving a step retains consent and adding a second call never inherits it. */
export function consentRequests(saved: Preferences, next: Preferences): ModelNode[] {
  const previous = new Map(activeModels(saved).map(node => [node.id, node.config]))
  return activeModels(next).filter(({ id, config }) => {
    const prior = previous.get(id)
    return config.target === 'provider' && (!prior || !sameModelTarget(prior, config)
      || (next.mode === 'auto' && saved.mode !== 'auto')
      || (config.terms && !prior.terms) || (config.useExamples && !prior.useExamples))
  })
}

export function disclosures(prefs: Preferences, node: ModelNode) {
  const index = prefs.pipeline.nodes.indexOf(node)
  return {
    statement: prefs.mode === 'auto' ? 'consent' : 'manualConsent',
    details: [
      prefs.pipeline.nodes.slice(0, index).some(step => step.enabled) ? 'beforeModel' : 'modelFirst',
      ...(node.config.terms ? ['termsHint'] as const : []),
      ...(node.config.useExamples ? ['examplesHint'] as const : []),
    ],
  } as const
}

/** Existing durable records only. Drop this conversion when the choices domain migrates to format 3. */
function fromFormatTwo(value: unknown): Preferences | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return
  const old = value as Record<string, unknown>
  const { target, provider, model, terms, useExamples = false, chunkModel = false, pipeline,
    mode, timeoutMs, smartOmitPeriod = false, sentenceSeparator = 'inline', ...extra } = old
  if (Object.keys(extra).length || !identifier(provider) || !identifier(model)
    || (mode !== 'raw' && mode !== 'manual' && mode !== 'auto')
    || (target !== 'apple' && target !== 'local' && target !== 'provider') || (target === 'local' && provider)
    || typeof terms !== 'boolean' || typeof useExamples !== 'boolean' || typeof chunkModel !== 'boolean') return
  const chunks = !('smartOmitPeriod' in old || 'sentenceSeparator' in old || 'chunkModel' in old)
    ? migrateLegacyPipeline(pipeline) : undefined
  const primary: ModelConfig = { target, provider: target === 'apple' ? '' : provider,
    model: target === 'apple' ? '' : model, terms, useExamples, chunkModel: chunks?.chunkModel ?? chunkModel }
  const converted = migrateModelSteps(chunks?.pipeline ?? pipeline, primary)
  if (!converted || ((terms || useExamples) && (mode === 'raw'
    || !converted.nodes.some(node => node.enabled && node.config === primary)))) return
  const active = hasActiveRewrite({ pipeline: converted })
  if (mode !== 'raw' && !active && !chunks?.hadActivePunctuationRewrite) return
  const prefs = {
    mode: active ? mode : 'raw',
    timeoutMs, sentenceSeparator, smartOmitPeriod: chunks?.smartOmitPeriod ?? smartOmitPeriod, pipeline: converted,
  }
  return valid(prefs) ? prefs : undefined
}

export function readChoice(value: unknown): Plan {
  const row = value as { format?: unknown; revision?: unknown; preferences?: unknown } | null
  const plan = row?.format === 3 ? readPlan(row) : row?.format === 2
    ? readPlan({ revision: row.revision, preferences: fromFormatTwo(row.preferences) }) : undefined
  if (!plan) throw new TypeError('Invalid dictation settings')
  return plan
}

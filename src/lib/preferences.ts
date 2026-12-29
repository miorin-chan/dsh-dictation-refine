import {
  activeLocalModels,
  hasActiveRewrite,
  LIGHT_WHISPER_ID,
  LLM_POLISH_ID,
  LOCAL_MODEL_NAMES,
  migrateLegacyPipeline,
  primaryModelIndex,
  resolvePipeline,
  usesPrimaryModel,
  isValidPipelineSpec,
  type MorphismRegistry,
  type PipelineSpec,
} from './pipeline.js'

export type SentenceSeparator = 'inline' | 'newline'

export interface Preferences {
  mode: 'raw' | 'manual' | 'auto'
  target: 'apple' | 'provider' | 'local'
  provider: string
  model: string
  timeoutMs: number
  terms: boolean
  useExamples: boolean
  smartOmitPeriod: boolean
  sentenceSeparator: SentenceSeparator
  chunkModel: boolean
  pipeline?: PipelineSpec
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
  mode: 'raw', target: 'provider', provider: '', model: '', timeoutMs: 3000,
  terms: false, useExamples: false,
  smartOmitPeriod: false, sentenceSeparator: 'inline', chunkModel: false,
}

export function displayNames(prefs: Preferences, registry: MorphismRegistry, apple: string) {
  const name = prefs.target === 'apple' ? apple
    : prefs.target === 'local' ? LOCAL_MODEL_NAMES[prefs.model] ?? prefs.model
    : `${prefs.provider} / ${prefs.model}`
  const stepTitle = (id: string) => {
    const def = registry.get(id)
    return id === LLM_POLISH_ID ? name : def?.label ?? id
  }
  const enabled = resolvePipeline(prefs).nodes.filter(node => node.enabled)
  const models = enabled.filter(node => registry.get(node.morphismId)?.execution === 'model')
  const model = (models.length ? models : enabled).map(node => stepTitle(node.morphismId)).join(' → ')
  return { model, stepTitle }
}

export function acceptsReferences(prefs: Preferences): boolean {
  return usesPrimaryModel(prefs) && !(prefs.target === 'local' && prefs.model === LIGHT_WHISPER_ID)
}

export function duplicateLocal(prefs: Preferences): boolean {
  const ids = activeLocalModels(prefs)
  return new Set(ids).size !== ids.length
}

export function validTimeout(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 500 && value <= 15000
}

function identifier(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 256 && !/[\u0000-\u001f\u007f]/u.test(value) && value.trim() === value
}

export function valid(value: unknown): value is Preferences {
  if (!value || typeof value !== 'object') return false
  const keys = Object.keys(value)
  const hasPipeline = Object.hasOwn(value, 'pipeline')
  if (keys.length !== (hasPipeline ? 11 : 10)) return false
  const {
    mode, target, provider, model, terms, useExamples, timeoutMs,
    smartOmitPeriod, sentenceSeparator, chunkModel, pipeline,
  } = value as Partial<Preferences>
  if (hasPipeline && !isValidPipelineSpec(pipeline)) return false
  const prefs = value as Preferences
  const usesLlm = usesPrimaryModel(prefs)
  return (mode === 'raw' || mode === 'manual' || mode === 'auto') && identifier(provider) && identifier(model)
    && (mode === 'raw' || hasActiveRewrite(prefs))
    && (target === 'apple' || (target === 'local' && !provider && (!usesLlm || !!model))
      || (target === 'provider' && (!usesLlm || !!(provider && model))))
    && validTimeout(timeoutMs) && typeof terms === 'boolean' && typeof useExamples === 'boolean'
    && typeof smartOmitPeriod === 'boolean'
    && (sentenceSeparator === 'inline' || sentenceSeparator === 'newline')
    && typeof chunkModel === 'boolean'
    && !duplicateLocal(prefs) && (acceptsReferences(prefs) || (!terms && !useExamples))
}

export function isPlan(value: unknown): value is Plan {
  const plan = value as Partial<Plan> | null
  return typeof plan?.revision === 'number' && Number.isSafeInteger(plan.revision) && plan.revision >= 0 && valid(plan.preferences)
}

// Older format-2 records and settings requests omit newer optional flags; default them safely off/inline.
export function readPlan(value: unknown): Plan | undefined {
  const row = value as { revision?: unknown; preferences?: unknown } | null
  if (!row?.preferences || typeof row.preferences !== 'object') return
  const plan = {
    revision: row.revision,
    preferences: {
      useExamples: false,
      smartOmitPeriod: false,
      sentenceSeparator: 'inline' as const,
      chunkModel: false,
      ...row.preferences,
    },
  }
  return isPlan(plan) ? plan : undefined
}

export function sameModelTarget(a: Preferences, b: Preferences) {
  return a.target === b.target && a.provider === b.provider && a.model === b.model
}

export function needsConsent(saved: Preferences, next: Preferences) {
  return usesPrimaryModel(next) && next.target === 'provider' && (!usesPrimaryModel(saved) || !sameModelTarget(saved, next)
    || (next.mode === 'auto' && saved.mode !== 'auto')
    || (next.terms && !saved.terms) || (next.useExamples && !saved.useExamples))
}

/** Labels that tell the user what a DSH model receives under these preferences, statement first. */
export function disclosures(prefs: Preferences) {
  return {
    statement: prefs.mode === 'auto' ? 'consent' : 'manualConsent',
    details: [
      primaryModelIndex(prefs) > 0 ? 'beforeModel' : 'modelFirst',
      ...(prefs.terms ? ['termsHint'] as const : []),
      ...(prefs.useExamples ? ['examplesHint'] as const : []),
    ],
  } as const
}

/**
 * Read a persisted `choices` record, migrating pre-`234c8b6` format-2 pipelines that still hold a
 * `sentence-chunks` node into `smartOmitPeriod`, `chunkModel`, and the remaining unary pipeline.
 *
 * Scope: durable `dictation_refine.choices` reads only (`POST /settings` uses `readPlan` directly).
 * Removal condition: remove after `0.4.0` pre-release profiles have re-saved settings or on the next
 * `dictation_refine` storage domain version bump.
 */
export function readChoice(value: unknown): Plan {
  if ((value as { format?: unknown } | null)?.format !== 2) throw new TypeError('Invalid dictation settings')
  const direct = readPlan(value)
  if (direct) return direct
  const row = value as { revision?: unknown; preferences?: Record<string, unknown> }
  const prefs = row.preferences
  if (
    prefs && typeof prefs === 'object' && !Array.isArray(prefs)
    && Object.hasOwn(prefs, 'pipeline')
    && !Object.hasOwn(prefs, 'smartOmitPeriod')
    && !Object.hasOwn(prefs, 'sentenceSeparator')
    && !Object.hasOwn(prefs, 'chunkModel')
  ) {
    const migrated = migrateLegacyPipeline(prefs.pipeline)
    if (migrated) {
      const needsRawFallback = (prefs.mode === 'manual' || prefs.mode === 'auto')
        && !hasActiveRewrite({ pipeline: migrated.pipeline })
      if (!needsRawFallback || migrated.hadActivePunctuationRewrite) {
        const plan = readPlan({
          revision: row.revision,
          preferences: {
            ...prefs,
            ...(needsRawFallback ? { mode: 'raw' } : {}),
            smartOmitPeriod: migrated.smartOmitPeriod,
            sentenceSeparator: 'inline',
            chunkModel: migrated.chunkModel,
            pipeline: migrated.pipeline,
          },
        })
        if (plan) return plan
      }
    }
  }
  throw new TypeError('Invalid dictation settings')
}

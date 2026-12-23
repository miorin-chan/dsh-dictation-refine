import {
  resolvePipeline,
  usesModel,
  isValidPipelineSpec,
  type MorphismRegistry,
  type PipelineSpec,
} from './pipeline.js'

export interface Preferences {
  mode: 'raw' | 'manual' | 'auto'
  target: 'apple' | 'provider' | 'local'
  provider: string
  model: string
  timeoutMs: number
  terms: boolean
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
  localModels: Choice[]
}

export const defaults: Preferences = {
  mode: 'raw', target: 'provider', provider: '', model: '', timeoutMs: 3000, terms: false,
}

export function displayNames(prefs: Preferences, registry: MorphismRegistry, apple: string) {
  const name = prefs.target === 'apple' ? apple : prefs.target === 'local' ? prefs.model : `${prefs.provider} / ${prefs.model}`
  const stepTitle = (id: string) => {
    const def = registry.get(id)
    return def?.execution === 'model' ? name : def?.label ?? id
  }
  const model = usesModel(prefs) ? name : resolvePipeline(prefs).nodes.filter(node => node.enabled)
    .map(node => stepTitle(node.morphismId)).join(' → ')
  return { model, stepTitle }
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
  if (keys.length !== (hasPipeline ? 7 : 6)) return false
  const { mode, target, provider, model, terms, timeoutMs, pipeline } = value as Partial<Preferences>
  if (hasPipeline && !isValidPipelineSpec(pipeline)) return false
  const prefs = value as Preferences
  const usesLlm = usesModel(prefs)
  return (mode === 'raw' || mode === 'manual' || mode === 'auto') && identifier(provider) && identifier(model)
    && (mode === 'raw' || resolvePipeline(prefs).nodes.some(node => node.enabled))
    && (target === 'apple' || (target === 'local' && !provider && (!usesLlm || !!model))
      || (target === 'provider' && (!usesLlm || !!(provider && model))))
    && validTimeout(timeoutMs) && typeof terms === 'boolean' && (usesLlm || !terms)
}

export function isPlan(value: unknown): value is Plan {
  const plan = value as Partial<Plan> | null
  return typeof plan?.revision === 'number' && Number.isSafeInteger(plan.revision) && plan.revision >= 0 && valid(plan.preferences)
}

export function needsConsent(saved: Preferences, next: Preferences) {
  return usesModel(next) && next.target === 'provider' && (!usesModel(saved) || saved.target !== 'provider'
    || next.provider !== saved.provider || next.model !== saved.model || (next.mode === 'auto' && saved.mode !== 'auto')
    || (next.terms && !saved.terms))
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

// Older profiles shared a cleanup switch with speech. Never infer consent for
// automatic processing, external providers or personal terms from that switch.
function legacyPlan(value: Record<string, unknown>): Plan | undefined {
  const { enabled, preferences, revision } = value
  if (typeof enabled !== 'boolean') return
  if (Object.keys(value).length === 1) return { preferences: { ...defaults }, revision: 0 }
  if (!record(preferences) || typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 1) return
  const { mode, provider, model, rules, timeoutMs, autoPolish, fallback } = preferences
  if (mode !== 'raw' && mode !== 'rules' && mode !== 'apple' && mode !== 'provider') return
  if (enabled !== (mode !== 'raw') || !identifier(provider) || !identifier(model) || !validTimeout(timeoutMs)) return
  if (mode === 'provider' && !(provider && model)) return
  if (!record(rules) || Object.keys(rules).length !== 5 || !['pauses', 'repeats', 'initials', 'spacing', 'fillers']
    .every(key => typeof rules[key] === 'boolean')) return
  if ('autoPolish' in preferences && typeof autoPolish !== 'boolean') return
  if ('fallback' in preferences && ('autoPolish' in preferences || (fallback !== 'rules' && fallback !== 'raw'))) return
  if (Object.keys(preferences).length !== ('autoPolish' in preferences || 'fallback' in preferences ? 6 : 5)) return
  const apple = mode === 'apple'
  return { revision, preferences: { ...defaults, mode: apple ? 'manual' : 'raw', target: apple ? 'apple' : 'provider',
    provider, model, timeoutMs } }
}

export function readChoice(value: unknown): Plan {
  if (record(value)) {
    if ('format' in value) {
      if (value.format === 2 && isPlan(value)) return { preferences: value.preferences, revision: value.revision }
    } else {
      const plan = legacyPlan(value)
      if (plan) return plan
    }
  }
  throw new TypeError('Invalid dictation settings')
}

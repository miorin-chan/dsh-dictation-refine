import {
  LLM_POLISH_ID,
  hasActivePass,
  hasEnabledMorphism,
  isValidPipelineSpec,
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
  renewConsent?: boolean
}

export const defaults: Preferences = {
  mode: 'raw', target: 'provider', provider: '', model: '', timeoutMs: 3000, terms: false,
}

export function modelName(prefs: Preferences, apple: string, acronyms = 'Acronyms') {
  if (!hasEnabledMorphism(prefs, LLM_POLISH_ID)) return acronyms
  return prefs.target === 'apple' ? apple : prefs.target === 'local' ? prefs.model : `${prefs.provider} / ${prefs.model}`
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
  if (hasPipeline && pipeline !== undefined && !isValidPipelineSpec(pipeline)) return false
  const prefs = value as Preferences
  const usesLlm = hasEnabledMorphism(prefs, LLM_POLISH_ID)
  return (mode === 'raw' || mode === 'manual' || mode === 'auto') && identifier(provider) && identifier(model)
    && (mode === 'raw' || hasActivePass(prefs))
    && (target === 'apple' || (target === 'local' && !provider && (mode === 'raw' || !usesLlm || !!model))
      || (target === 'provider' && (mode === 'raw' || !usesLlm || !!(provider && model))))
    && validTimeout(timeoutMs) && typeof terms === 'boolean' && ((mode !== 'raw' && usesLlm) || !terms)
}

export function isPlan(value: unknown): value is Plan {
  const plan = value as Partial<Plan> | null
  return typeof plan?.revision === 'number' && Number.isSafeInteger(plan.revision) && plan.revision >= 0 && valid(plan.preferences)
}

export function needsConsent(saved: Preferences, next: Preferences) {
  const savedLlm = saved.mode !== 'raw' && hasEnabledMorphism(saved, LLM_POLISH_ID)
  const nextLlm = next.mode !== 'raw' && hasEnabledMorphism(next, LLM_POLISH_ID)
  return nextLlm && next.target === 'provider' && (!savedLlm || saved.target !== 'provider'
    || next.provider !== saved.provider || next.model !== saved.model || (next.mode === 'auto' && saved.mode !== 'auto')
    || (next.terms && !saved.terms))
}

// Read the old record in place. Only an explicit save writes the new format.
export function readChoice(value: unknown): Plan & { renewConsent?: boolean } {
  if (isPlan(value) && 'format' in value && value.format === 2) {
    return { preferences: value.preferences, revision: value.revision }
  }
  if (!value || typeof value !== 'object' || !('enabled' in value) || typeof value.enabled !== 'boolean') {
    throw new TypeError('Invalid dictation settings')
  }
  const { preferences: old, revision } = value as { preferences?: Record<string, unknown>; revision?: number }
  const apple = old?.mode === 'apple'
  return {
    revision: typeof revision === 'number' && Number.isSafeInteger(revision) && revision >= 0 ? revision : 0,
    preferences: {
      ...defaults, target: apple ? 'apple' : 'provider', mode: apple && value.enabled ? 'manual' : 'raw',
      provider: identifier(old?.provider) ? old.provider : '', model: identifier(old?.model) ? old.model : '',
      timeoutMs: validTimeout(old?.timeoutMs) ? old.timeoutMs : defaults.timeoutMs,
    },
    ...(old?.mode === 'provider' && { renewConsent: true }),
  }
}

import type { RuleOptions } from './cleanup.js'

// The registered speech provider id is stable across Qwen model sizes and backends.
export const qwenProvider = 'qwen3-asr-1.7b'

export interface Preferences {
  mode: 'raw' | 'rules' | 'apple' | 'provider'
  rules: RuleOptions
  autoPolish: boolean
  timeoutMs: number
  provider: string
  model: string
}

export const results = ['rules', 'polished', 'timeout', 'failed', 'unchanged', 'manual'] as const

export interface SettingsSnapshot {
  preferences: Preferences
  retrySupported: true
  renewConsent?: boolean
  macHost: boolean
  appleAvailable: boolean
  asyncSupported: boolean
  manualOnly: boolean
  providers: { id: string; name: string }[]
  last?: typeof results[number]
  revision: number
}

export function defaults(enabled: boolean): Preferences {
  return {
    mode: enabled ? 'rules' : 'raw',
    rules: { pauses: true, repeats: true, initials: true, spacing: false, fillers: false },
    autoPolish: true, timeoutMs: 3000, provider: '', model: '',
  }
}

function identifier(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 256 && !/[\u0000-\u001f\u007f]/u.test(value) && value.trim() === value
}

export function isPreferences(value: unknown): value is Preferences {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const { mode, rules, autoPolish, timeoutMs, provider, model } = value as Partial<Preferences>
  return (mode === 'raw' || mode === 'rules' || mode === 'apple' || mode === 'provider')
    && identifier(provider) && identifier(model) && (mode !== 'provider' || !!(provider && model))
    && typeof timeoutMs === 'number' && Number.isInteger(timeoutMs) && timeoutMs >= 500 && timeoutMs <= 15000
    && !!rules && typeof rules === 'object' && !Array.isArray(rules) && Object.keys(rules).length === 5
    && [rules.pauses, rules.repeats, rules.initials, rules.spacing, rules.fillers].every(v => typeof v === 'boolean')
    && typeof autoPolish === 'boolean' && Object.keys(value).length === 6
}

// Earlier profiles always ran the selected model automatically, with or without a fallback setting.
export function parseStoredPreferences(value: unknown): Preferences | undefined {
  if (isPreferences(value)) return value
  if (!value || typeof value !== 'object' || Array.isArray(value) || 'autoPolish' in value) return
  const { fallback, ...previous } = value as Record<string, unknown>
  if ('fallback' in value && fallback !== 'rules' && fallback !== 'raw') return
  const preferences = { ...previous, autoPolish: true }
  if (isPreferences(preferences)) return preferences
}

export function needsConsent(saved: Preferences, next: Preferences) {
  return next.mode === 'provider' && (saved.mode !== 'provider' || next.provider !== saved.provider
    || next.model !== saved.model || (next.autoPolish && !saved.autoPolish))
}

// A manual grant for a new provider or model must never enable later automatic sends.
export function manualPreferences(saved: Preferences, next: Preferences): Preferences {
  const autoPolish = saved.autoPolish && !needsConsent(saved, next)
  return { ...next, autoPolish }
}

// Allow switching off automatic calls even when the saved model or its catalog is offline.
export function disablesAutoPolish(saved: Preferences, next: Preferences) {
  return (saved.mode === 'provider' || saved.mode === 'apple') && next.mode === saved.mode
    && saved.autoPolish && !next.autoPolish && saved.provider === next.provider && saved.model === next.model
}

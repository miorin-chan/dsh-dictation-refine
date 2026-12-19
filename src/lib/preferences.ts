import type { RuleOptions } from './cleanup.js'

export interface Preferences {
  mode: 'raw' | 'rules' | 'apple' | 'provider'
  rules: RuleOptions
  timeoutMs: number
  provider: string
  model: string
}

export const results = ['rules', 'polished', 'timeout', 'failed', 'unchanged'] as const

export interface SettingsSnapshot {
  preferences: Preferences
  retrySupported: true
  renewConsent?: boolean
  appleAvailable: boolean
  asyncSupported: boolean
  providers: { id: string; name: string }[]
  last?: typeof results[number]
  revision: number
}

export function defaults(enabled: boolean): Preferences {
  return {
    mode: enabled ? 'rules' : 'raw',
    rules: { pauses: true, repeats: true, initials: true, spacing: false, fillers: false },
    timeoutMs: 3000, provider: '', model: '',
  }
}

function identifier(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 256 && !/[\u0000-\u001f\u007f]/u.test(value) && value.trim() === value
}

export function isPreferences(value: unknown): value is Preferences {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const { mode, rules, timeoutMs, provider, model } = value as Partial<Preferences>
  return (mode === 'raw' || mode === 'rules' || mode === 'apple' || mode === 'provider')
    && identifier(provider) && identifier(model) && (mode !== 'provider' || !!(provider && model))
    && typeof timeoutMs === 'number' && Number.isInteger(timeoutMs) && timeoutMs >= 500 && timeoutMs <= 15000
    && !!rules && typeof rules === 'object' && !Array.isArray(rules) && Object.keys(rules).length === 5
    && [rules.pauses, rules.repeats, rules.initials, rules.spacing, rules.fillers].every(v => typeof v === 'boolean')
    && Object.keys(value).length === 5
}

// Accept the retired option only when reading a previously saved profile.
export function parseStoredPreferences(value: unknown): Preferences | undefined {
  if (isPreferences(value)) return value
  if (!value || typeof value !== 'object' || Array.isArray(value) || !('fallback' in value)) return
  const { fallback, ...preferences } = value
  if ((fallback === 'rules' || fallback === 'raw') && isPreferences(preferences)) return preferences
}

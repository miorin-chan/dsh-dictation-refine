import type { RuleOptions } from './cleanup.js'

export interface Preferences {
  mode: 'raw' | 'rules' | 'apple' | 'provider'
  rules: RuleOptions
  timeoutMs: number
  fallback: 'raw' | 'rules'
  provider: string
  model: string
}

export const results = ['rules', 'polished', 'timeout', 'failed', 'unchanged'] as const

export interface SettingsSnapshot {
  preferences: Preferences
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
    timeoutMs: 3000, fallback: 'rules', provider: '', model: '',
  }
}

function identifier(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 256 && !/[\u0000-\u001f\u007f]/u.test(value) && value.trim() === value
}

export function isPreferences(value: unknown): value is Preferences {
  if (!value || typeof value !== 'object') return false
  const { mode, rules, timeoutMs, fallback, provider, model } = value as Partial<Preferences>
  return (mode === 'raw' || mode === 'rules' || mode === 'apple' || mode === 'provider')
    && identifier(provider) && identifier(model) && (mode !== 'provider' || !!(provider && model))
    && (fallback === 'raw' || fallback === 'rules') && typeof timeoutMs === 'number'
    && Number.isInteger(timeoutMs) && timeoutMs >= 500 && timeoutMs <= 15000
    && !!rules && typeof rules === 'object' && Object.keys(rules).length === 5
    && [rules.pauses, rules.repeats, rules.initials, rules.spacing, rules.fillers].every(v => typeof v === 'boolean')
    && Object.keys(value).length === 6
}

import type { Preferences, SettingsSnapshot } from './preferences.js'

export type Choice = SettingsSnapshot['providers'][number]
export type Catalog = { provider: string, models: Choice[] }
export const modes = ['raw', 'rules', 'apple', 'provider'] as const
export const rules = ['pauses', 'repeats', 'initials', 'spacing', 'fillers'] as const
export const results = ['rules', 'polished', 'protected', 'timeout', 'failed', 'rejected', 'unchanged'] as const

export function choices(value: unknown): value is Choice[] {
  return Array.isArray(value) && value.every(item => typeof item?.id === 'string' && item.id.trim()
    && typeof item.name === 'string') && new Set(value.map(item => item.id)).size === value.length
}

export function validTimeout(value: number) {
  return Number.isInteger(value) && value >= 500 && value <= 15000
}

export function snapshot(value: unknown): value is SettingsSnapshot {
  if (!value || typeof value !== 'object') return false
  const s = value as SettingsSnapshot
  const p = s.preferences
  return Number.isSafeInteger(s.revision) && s.revision >= 0 && typeof s.appleAvailable === 'boolean' && typeof s.asyncSupported === 'boolean'
    && choices(s.providers) && (s.last === undefined || results.includes(s.last))
    && modes.includes(p?.mode) && rules.every(key => typeof p.rules?.[key] === 'boolean') && validTimeout(p.timeoutMs)
    && (p.fallback === 'raw' || p.fallback === 'rules') && typeof p.provider === 'string' && typeof p.model === 'string'
    && (p.mode !== 'provider' || !!(p.provider && p.model))
}

export function unavailable(s: SettingsSnapshot, mode: Preferences['mode']) {
  if (mode === 'rules' || mode === 'raw') return
  if (!s.asyncSupported) return 'needsAsync'
  if (mode === 'apple' && !s.appleAvailable) return 'needsApple'
  if (mode === 'provider' && !s.providers.length) return 'needsProvider'
}

export function needsConsent(saved: Preferences, next: Preferences) {
  return next.mode === 'provider' && (saved.mode !== 'provider' || next.provider !== saved.provider || next.model !== saved.model)
}

// Keep an unconfirmed provider/model pair in the editor when switching tabs,
// but never persist it as a side effect of applying a different mode.
export function pendingPreferences(saved: Preferences, draft: Preferences): Preferences {
  return draft.mode === 'provider' ? draft : { ...draft, provider: saved.provider, model: saved.model }
}

export function saveRequest(s: SettingsSnapshot, draft: Preferences, catalog: Catalog | undefined, consent: boolean) {
  const next = pendingPreferences(s.preferences, draft)
  if (!validTimeout(next.timeoutMs) || unavailable(s, next.mode)) return
  if (next.mode === 'provider' && (!s.providers.some(item => item.id === next.provider)
    || catalog?.provider !== next.provider || !catalog.models.some(item => item.id === next.model))) return
  const confirm = needsConsent(s.preferences, next)
  if (confirm && !consent) return
  return { preferences: next, revision: s.revision, ...(confirm && { consent: true as const }) }
}

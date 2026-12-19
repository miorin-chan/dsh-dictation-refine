import { disablesAutoPolish, isPreferences, needsConsent, results, type Preferences, type SettingsSnapshot } from './preferences.js'

export type Choice = SettingsSnapshot['providers'][number]
export type Catalog = { provider: string, models: Choice[] }
export const modes = ['raw', 'rules', 'apple', 'provider'] as const
export const rules = ['pauses', 'repeats', 'initials', 'spacing', 'fillers'] as const

export function rulePanel({ mode }: Preferences) {
  if (mode === 'rules') return 'basic'
}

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
  return s.retrySupported === true && isPreferences(s.preferences)
    && Number.isSafeInteger(s.revision) && s.revision >= 0 && typeof s.appleAvailable === 'boolean' && typeof s.asyncSupported === 'boolean'
    && choices(s.providers) && (s.last === undefined || results.includes(s.last))
    && (s.renewConsent === undefined || typeof s.renewConsent === 'boolean')
}

export function unavailable(s: SettingsSnapshot, mode: Preferences['mode']) {
  if (mode === 'rules' || mode === 'raw') return
  if (!s.asyncSupported) return 'needsAsync'
  if (mode === 'apple' && !s.appleAvailable) return 'needsApple'
  if (mode === 'provider' && !s.providers.length) return 'needsProvider'
}

// Switching tabs keeps draft edits, but applying a mode only saves visible settings.
export function pendingPreferences(saved: Preferences, draft: Preferences): Preferences {
  const modelMode = draft.mode === 'apple' || draft.mode === 'provider'
  return {
    ...draft,
    rules: rulePanel(draft) ? draft.rules : saved.rules,
    autoPolish: modelMode ? draft.autoPolish : saved.autoPolish,
    timeoutMs: modelMode ? draft.timeoutMs : saved.timeoutMs,
    provider: draft.mode === 'provider' ? draft.provider : saved.provider,
    model: draft.mode === 'provider' ? draft.model : saved.model,
  }
}

export function saveRequest(s: SettingsSnapshot, draft: Preferences, catalog: Catalog | undefined, consent: boolean) {
  const next = pendingPreferences(s.preferences, draft)
  if (s.retrySupported !== true || !isPreferences(next)) return
  if (disablesAutoPolish(s.preferences, next)) return { preferences: next, revision: s.revision }
  if (unavailable(s, next.mode)) return
  if (next.mode === 'provider' && (!s.providers.some(item => item.id === next.provider)
    || catalog?.provider !== next.provider || !catalog.models.some(item => item.id === next.model))) return
  const confirm = needsConsent(s.preferences, next)
  if (confirm && !consent) return
  return { preferences: next, revision: s.revision, ...(confirm && { consent: 'full-transcript' as const }) }
}

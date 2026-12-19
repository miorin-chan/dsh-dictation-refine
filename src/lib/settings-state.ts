import { disablesAutoPolish, isPreferences, manualPreferences, needsConsent, results, type Preferences, type SettingsSnapshot } from './preferences.js'

export type Choice = SettingsSnapshot['providers'][number]
export type Catalog = { provider: string, models: Choice[] }
const modes = ['raw', 'rules', 'apple', 'provider'] as const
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
    && typeof s.manualOnly === 'boolean' && (!s.manualOnly || s.asyncSupported)
    && typeof s.macHost === 'boolean' && (s.macHost || (!s.appleAvailable && s.preferences.mode !== 'apple'))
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

export function modeOptions(s: SettingsSnapshot) {
  return modes.filter(value => (value !== 'apple' || s.macHost) && (value !== 'rules' || !s.manualOnly))
    .map(value => ({ value, reason: unavailable(s, value) } as const))
}

export function displayedMode(s: SettingsSnapshot, prefs: Preferences) {
  return s.manualOnly && prefs.mode === 'rules' ? 'raw' : prefs.mode
}

export function polishControl(saved: SettingsSnapshot, draft: Preferences) {
  const checked = !saved.manualOnly && draft.autoPolish
  const disabled = saved.manualOnly || (draft.mode === 'apple' && !!unavailable(saved, draft.mode) && !checked)
  return { checked, disabled, description: saved.manualOnly ? 'manualOnly' : checked ? 'detail' : 'manualDetail' } as const
}

// Never persist unfinished choices from a different tab.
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
  const pending = pendingPreferences(s.preferences, draft)
  const next = s.manualOnly ? manualPreferences(s.preferences, pending) : pending
  if (s.retrySupported !== true || !isPreferences(next) || (next.mode === 'apple' && !s.macHost)
    || (s.manualOnly && next.mode === 'rules')) return
  if (disablesAutoPolish(s.preferences, next)) return { preferences: next, revision: s.revision }
  if (unavailable(s, next.mode)) return
  if (next.mode === 'provider' && (!s.providers.some(item => item.id === next.provider)
    || catalog?.provider !== next.provider || !catalog.models.some(item => item.id === next.model))) return
  const confirm = needsConsent(s.preferences, next)
  if (confirm && !consent) return
  return { preferences: next, revision: s.revision, ...(confirm && { consent: 'full-transcript' as const }) }
}

type Save = NonNullable<ReturnType<typeof saveRequest>>

// One writer per settings page. An accepted edit can finish after the page closes.
// Merge rapid edits within a mode, but finish its changes before switching to another mode.
export function settingsWriter(initial: SettingsSnapshot, send: (body: Save) => Promise<SettingsSnapshot>,
  committed: (state: SettingsSnapshot, draft: Preferences) => void) {
  type Edit = { draft: Preferences; catalog: Catalog | undefined; consent: boolean; projected: Preferences }
  let saved = initial
  const pending: Edit[] = []
  let writing: Save | undefined
  return async function submit(draft: Preferences, catalog: Catalog | undefined, consent: boolean) {
    const merge = pending.at(-1)?.draft.mode === draft.mode
    const preferences = pending.at(merge ? -2 : -1)?.projected ?? writing?.preferences ?? saved.preferences
    const next = saveRequest({ ...saved, preferences }, draft, catalog, consent)
    if (!next) return
    if (merge) pending.pop()
    pending.push({ draft, catalog, consent, projected: next.preferences })
    if (writing) return
    try {
      while (pending.length) {
        const edit = pending.shift()!
        const body = saveRequest(saved, edit.draft, edit.catalog, edit.consent)
        if (!body || JSON.stringify(body.preferences) === JSON.stringify(saved.preferences)) continue
        writing = body
        saved = await send(body)
        committed(saved, edit.draft)
      }
    } finally {
      writing = undefined
      pending.length = 0
    }
  }
}

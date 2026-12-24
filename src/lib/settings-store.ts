import {
  isAppleReason, isPlan, needsConsent, sameModelTarget, valid,
  type Choice, type Preferences, type Settings,
} from './preferences.js'
import { usesModel } from './pipeline.js'

const CHANNEL = 'dsh-dictation-refine'

interface ReadyView {
  readonly kind: 'ready'
  /** What the Host confirmed last. */
  readonly saved: Settings
  /** What the page shows. The same object as `saved.preferences` while nothing is waiting. */
  readonly draft: Preferences
  /** The draft on its way to the Host. */
  readonly saving?: Preferences
  readonly notice?: 'conflict' | 'saveFailed'
}

export type SettingsView = { readonly kind: 'loading' | 'unavailable' } | ReadyView

export function isChoices(data: unknown): data is Choice[] {
  return Array.isArray(data) && data.every(item => typeof item?.id === 'string' && typeof item.name === 'string')
}

async function request(signal: AbortSignal, body?: object): Promise<Settings> {
  const response = await fetch(new URL('api/dictation-refine/settings', document.baseURI), {
    signal: AbortSignal.any([signal, AbortSignal.timeout(12000)]), cache: 'no-store',
    ...(body && { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
  })
  if (!response.ok) throw response
  const data = await response.json()
  if (!isChoices(data?.providers) || !isChoices(data.localModels) || typeof data.macHost !== 'boolean'
    || typeof data.appleAvailable !== 'boolean' || (data.appleReason !== undefined && !isAppleReason(data.appleReason))
    || !isPlan(data)) throw new Error('Invalid settings')
  return data as Settings
}

const same = (a: Preferences, b: Preferences) => JSON.stringify(a) === JSON.stringify(b)
const ready = (saved: Settings): ReadyView => ({ kind: 'ready', saved, draft: saved.preferences })

/**
 * Settings shown on the page and their way to the Host.
 *
 * An edit shows at once and is saved in the background, one request at a time. Edits made meanwhile are sent
 * together afterwards, so the controls never lock. A draft that is incomplete or needs consent stays on the page.
 */
export function createSettingsStore() {
  let view: SettingsView = { kind: 'loading' }
  let consented: Preferences | undefined
  let reading: AbortController | undefined
  let channel: BroadcastChannel | undefined
  const listeners = new Set<() => void>()

  function set(next: SettingsView) {
    view = next
    for (const listener of listeners) listener()
  }

  function cancelRead() {
    reading?.abort()
    reading = undefined
  }

  function read(settled: (saved?: Settings) => void) {
    cancelRead()
    const controller = reading = new AbortController()
    const finish = (saved?: Settings) => {
      if (reading !== controller) return
      reading = undefined
      settled(saved)
    }
    request(controller.signal).then(finish, () => finish())
  }

  function reload() {
    set({ kind: 'loading' })
    read(saved => set(saved ? ready(saved) : { kind: 'unavailable' }))
  }

  /** Reload quietly, unless the page holds something the reload would replace. A failure keeps the page as it is. */
  function refresh(supersede = false) {
    if (view.kind !== 'ready' || view.saving || view.notice || view.draft !== view.saved.preferences) return
    if (reading && !supersede) return
    read(saved => { if (saved) set(ready(saved)) })
  }

  function flush() {
    if (view.kind !== 'ready' || view.saving) return
    const { saved, draft } = view
    if (draft === saved.preferences) return
    if (same(draft, saved.preferences)) return set(ready(saved))
    if (!valid(draft)) return
    const consent = needsConsent(saved.preferences, draft)
    if (consent && consented !== draft) return
    set({ ...view, saving: draft })
    request(new AbortController().signal, { preferences: draft, revision: saved.revision,
      ...(consent && { consent: 'transcript', termsConsent: draft.terms, examplesConsent: draft.useExamples }) }).then(next => {
      const latest = view.kind === 'ready' && view.draft !== draft ? view.draft : next.preferences
      set({ ...ready(next), draft: latest })
      channel?.postMessage('reload')
      flush()
    }, error => {
      set({ ...ready(saved), notice: error?.status === 409 ? 'conflict' : 'saveFailed' })
    })
  }

  return {
    read: () => view,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    /** Load, then follow window focus and other tabs until the returned function runs. */
    open() {
      const onFocus = () => refresh()
      const onVisible = () => { if (!document.hidden) refresh() }
      window.addEventListener('focus', onFocus)
      document.addEventListener('visibilitychange', onVisible)
      try {
        channel = new BroadcastChannel(CHANNEL)
        channel.onmessage = () => refresh(true)
      } catch { /* Focus still refreshes without BroadcastChannel. */ }
      reload()
      return () => {
        window.removeEventListener('focus', onFocus)
        document.removeEventListener('visibilitychange', onVisible)
        channel?.close()
        channel = undefined
        cancelRead()
      }
    },
    reload,
    edit(patch: Partial<Preferences>) {
      if (view.kind !== 'ready' || view.notice === 'conflict') return
      cancelRead()
      const { saved, draft, saving } = view
      const next = { ...draft, ...patch }
      const keepsReferences = usesModel(next) && sameModelTarget(draft, next)
      set({ kind: 'ready', saved, saving, draft: keepsReferences ? next : { ...next, terms: false, useExamples: false } })
      flush()
    },
    /** Agree to what the current draft sends out. A later edit needs its own agreement. */
    agree() {
      if (view.kind !== 'ready') return
      consented = view.draft
      flush()
    },
    /** Drop what is waiting on the page. An edit already on its way still arrives. */
    discard() {
      if (view.kind === 'ready') set({ ...view, draft: view.saving ?? view.saved.preferences })
    },
  }
}

export type SettingsStore = ReturnType<typeof createSettingsStore>

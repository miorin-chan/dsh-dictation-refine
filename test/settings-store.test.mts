import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { DEFAULT_PIPELINE } from '../lib/pipeline.js'
import { LOCAL_INSTRUCT_BUNDLE, defaults, disclosures, resolveLocalTargetView, type Preferences, type Settings } from '../lib/preferences.js'
import { canNavigateToLocalPlugin, createSettingsStore, navigateToLocalPlugin } from '../lib/settings-store.js'

type Write = { revision: number; preferences: Preferences; consent?: string; termsConsent?: boolean; examplesConsent?: boolean }

const channels = new Set<Channel>()
/** Delivers at once, so tests need no timing. */
class Channel {
  onmessage: ((event: { data: unknown }) => void) | null = null
  constructor(_name: string) { channels.add(this) }
  postMessage(data: unknown) { for (const peer of channels) if (peer !== this) peer.onmessage?.({ data }) }
  close() { channels.delete(this) }
}
const page = {
  window: new EventTarget(),
  document: Object.assign(new EventTarget(), { baseURI: 'http://fixture/', hidden: false }),
  BroadcastChannel: Channel,
}
Object.assign(globalThis, page)

const settle = () => new Promise(resolve => setImmediate(resolve))
const manual: Preferences = { ...defaults, mode: 'manual', provider: 'test', model: 'm1' }

/** A Host that keeps settings. `hold` makes the next request wait until it is released. */
function host(t: TestContext, preferences: Preferences) {
  const state = {
    settings: { revision: 1, preferences, macHost: false, appleAvailable: false,
      providers: [{ id: 'test', name: 'Test' }], localModels: [] } as Settings,
    reads: 0, writes: [] as Write[], signals: [] as AbortSignal[], fail: undefined as number | undefined,
    hold: undefined as Promise<void> | undefined,
  }
  t.mock.method(globalThis, 'fetch', async (_url: URL, init: RequestInit) => {
    state.signals.push(init.signal!)
    const body = init.method === 'POST' ? JSON.parse(String(init.body)) as Write : undefined
    if (body) state.writes.push(body)
    else state.reads++
    const { hold, fail } = state
    state.hold = state.fail = undefined
    await hold
    if (fail) return new Response(null, { status: fail })
    if (body) state.settings = { ...state.settings, revision: state.settings.revision + 1, preferences: body.preferences }
    return Response.json(state.settings)
  })
  return Object.assign(state, {
    holdNext() {
      const { promise, resolve } = Promise.withResolvers<void>()
      state.hold = promise
      return resolve
    },
  })
}

async function openStore(t: TestContext) {
  const store = createSettingsStore()
  const close = store.open()
  t.after(close)
  await settle()
  return { store, close, ready() {
    const view = store.read()
    assert.ok(view.kind === 'ready')
    return view
  } }
}

test('edits show at once, and those made during a save follow it in one request', async t => {
  const server = host(t, manual)
  const { store, ready } = await openStore(t)
  const release = server.holdNext()
  store.edit({ timeoutMs: 4000 })
  store.edit({ timeoutMs: 5000 })
  store.edit({ timeoutMs: 6000 })
  assert.equal(ready().draft.timeoutMs, 6000)
  assert.equal(server.writes.length, 1)
  release()
  await settle()
  assert.deepEqual(server.writes.map(write => [write.revision, write.preferences.timeoutMs]), [[1, 4000], [2, 6000]])
  assert.equal(ready().draft, ready().saved.preferences)

  // Returning to the saved value needs no request.
  store.edit({ mode: 'auto' })
  store.edit({ mode: 'manual' })
  await settle()
  assert.equal(server.writes.length, 2)
})

test('anything newly sent out waits for consent to exactly that draft', async t => {
  const server = host(t, { ...manual, terms: true })
  const { store, ready } = await openStore(t)
  store.edit({ useExamples: true })
  await settle()
  assert.equal(server.writes.length, 0)
  assert.deepEqual(disclosures(ready().draft), { statement: 'manualConsent', details: ['beforeModel', 'termsHint', 'examplesHint'] })
  store.discard()
  assert.equal(ready().draft.useExamples, false)
  assert.equal(ready().draft.terms, true)

  store.edit({ useExamples: true })
  store.edit({ terms: false })
  store.agree()
  await settle()
  assert.deepEqual(server.writes, [{ revision: 1, preferences: { ...manual, useExamples: true },
    consent: 'transcript', examplesConsent: true, termsConsent: false }])

  store.edit({ mode: 'auto' })
  assert.deepEqual(disclosures(ready().draft), { statement: 'consent', details: ['beforeModel', 'examplesHint'] })
  store.agree()
  await settle()
  assert.equal(server.writes.length, 2)

  // Without the model nothing leaves the Host, so references are cleared and no consent is asked.
  const [acronyms, model] = DEFAULT_PIPELINE.nodes
  store.edit({ pipeline: { version: 1, nodes: [acronyms, { ...model, enabled: false }] } })
  await settle()
  assert.equal(server.writes[2].consent, undefined)
  assert.equal(server.writes[2].preferences.useExamples, false)
  store.edit({ pipeline: { version: 1, nodes: [model, acronyms] } })
  await settle()
  assert.equal(server.writes.length, 3)
  assert.deepEqual(disclosures(ready().draft), { statement: 'consent', details: ['modelFirst'] })
})

test('cancelling a waiting edit keeps the one already being saved', async t => {
  const server = host(t, manual)
  const { store, ready } = await openStore(t)
  const release = server.holdNext()
  store.edit({ timeoutMs: 4000 })
  store.edit({ mode: 'auto' })
  store.discard()
  release()
  await settle()
  assert.equal(server.writes.length, 1)
  assert.deepEqual([ready().draft.mode, ready().draft.timeoutMs], ['manual', 4000])
})

test('a failed save returns to the saved settings, and a conflict blocks edits until reload', async t => {
  const server = host(t, manual)
  const { store, ready } = await openStore(t)
  server.fail = 500
  store.edit({ timeoutMs: 4000 })
  await settle()
  assert.deepEqual([ready().notice, ready().draft.timeoutMs], ['saveFailed', defaults.timeoutMs])
  store.edit({ timeoutMs: 4000 })
  await settle()
  assert.deepEqual([ready().notice, ready().draft.timeoutMs], [undefined, 4000])

  server.fail = 409
  store.edit({ timeoutMs: 5000 })
  await settle()
  store.edit({ timeoutMs: 6000 })
  assert.deepEqual([ready().notice, ready().draft.timeoutMs, server.writes.length], ['conflict', 4000, 3])
  store.reload()
  assert.equal(store.read().kind, 'loading')
  await settle()
  assert.equal(ready().notice, undefined)

  server.fail = 503
  store.reload()
  await settle()
  assert.equal(store.read().kind, 'unavailable')
})

test('focus, visibility and other tabs refresh quietly, but never over a waiting edit', async t => {
  const server = host(t, manual)
  const { store, close, ready } = await openStore(t)
  const focus = () => page.window.dispatchEvent(new Event('focus'))
  const visible = () => page.document.dispatchEvent(new Event('visibilitychange'))
  server.settings = { ...server.settings, localModels: [{ id: 'qwen', name: 'Qwen' }] }
  const release = server.holdNext()
  focus()
  visible()
  assert.equal(server.reads, 2, 'one refresh serves both events')
  assert.equal(store.read().kind, 'ready', 'a refresh does not show loading')
  release()
  await settle()
  assert.equal(ready().saved.localModels.length, 1)

  page.document.hidden = true
  visible()
  assert.equal(server.reads, 2)
  page.document.hidden = false
  server.fail = 503
  visible()
  await settle()
  assert.equal(ready().saved.localModels.length, 1, 'a failed refresh keeps the page')

  // A stale read cannot replace an edit that started after it.
  const stale = server.holdNext()
  focus()
  store.edit({ target: 'local', provider: '', model: '' })
  assert.equal(server.signals.at(-1)!.aborted, true)
  stale()
  // A subsequent quiet refresh updates availability for the same revision without wiping the unsaved draft.
  server.settings = { ...server.settings, localPluginActive: true, localModels: [{ id: 'qwen', name: 'Qwen' }] }
  focus()
  await settle()
  assert.equal(server.reads, 5)
  assert.equal(ready().draft.target, 'local')
  assert.equal(ready().saved.localPluginActive, true)
  assert.equal(ready().saved.localModels.length, 1)
  // A refresh whose revision moved ahead elsewhere leaves the unsaved draft intact.
  const currentRevision = ready().saved.revision
  server.settings = {
    ...server.settings,
    revision: currentRevision + 1,
    preferences: { ...server.settings.preferences, timeoutMs: 9000 },
    localPluginActive: false,
    localModels: [],
  }
  store.refresh()
  await settle()
  assert.equal(server.reads, 6)
  assert.equal(ready().draft.target, 'local')
  assert.equal(ready().saved.revision, currentRevision)
  assert.equal(ready().saved.localPluginActive, true)
  server.settings = { ...server.settings, revision: currentRevision, preferences: manual }
  store.discard()

  // Another tab follows a save, superseding its own older read. The saving tab does not reload.
  const other = await openStore(t)
  const older = server.holdNext()
  focus()
  const before = server.reads
  store.edit({ mode: 'raw' })
  await settle()
  older()
  await settle()
  assert.equal(server.reads, before + 1)
  assert.deepEqual([ready().draft.mode, other.ready().draft.mode], ['raw', 'raw'])

  close()
  other.close()
  focus()
  visible()
  assert.equal(server.reads, before + 1)
  assert.equal(channels.size, 0)
})

test('returning from model management supersedes stale reads and leaves first use and replacement to the picker', async t => {
  const server = host(t, defaults)
  const { store, ready } = await openStore(t)
  store.edit({ mode: 'manual', target: 'local', timeoutMs: 8000 })
  const stale = server.holdNext()
  store.refresh()
  const signal = server.signals.at(-1)!
  const first = { id: 'a', name: 'First' }
  server.settings = { ...server.settings, localPluginActive: true, localModels: [first] }
  const finish = server.holdNext()
  store.refreshModels()
  assert.ok(signal.aborted)
  assert.equal(ready().modelRefresh, 'loading')
  store.edit({ chunkModel: true })
  stale()
  finish()
  await settle()
  assert.equal(ready().modelRefresh, undefined)
  assert.deepEqual(ready().saved.localModels, [first])
  assert.deepEqual(ready().draft, { ...defaults, target: 'local', mode: 'manual', timeoutMs: 8000, chunkModel: true })
  assert.equal(server.writes.length, 0)
  store.edit({ model: first.id })
  await settle()
  const second = { id: 'b', name: 'Second' }
  server.settings = { ...server.settings, localModels: [second] }
  store.refreshModels()
  await settle()
  assert.equal(ready().draft.model, first.id, 'removing the active model does not silently replace it')
  assert.deepEqual(ready().saved.localModels, [second])
  assert.equal(server.writes.length, 1)
  store.edit({ model: second.id })
  await settle()
  assert.deepEqual(server.writes.map(w => w.preferences.model), ['a', 'b'])
})

test('a failed manager refresh can retry, and a concurrent settings change never overwrites the draft', async t => {
  const server = host(t, manual)
  const { store, ready } = await openStore(t)
  store.edit({ target: 'local', provider: '', model: '' })
  const draft = ready().draft
  server.fail = 503
  store.refreshModels()
  await settle()
  assert.equal(ready().modelRefresh, 'failed')
  assert.equal(ready().draft, draft)
  server.settings.revision++
  store.refreshModels()
  await settle()
  assert.equal(ready().notice, 'conflict')
  assert.equal(ready().draft, draft)
  store.edit({ model: 'b' })
  assert.equal(server.writes.length, 0)
})

test('settings validation rejects malformed localPluginActive values', async t => {
  const server = host(t, manual)
  const { store } = await openStore(t)
  for (const localPluginActive of ['yes', 1, null]) {
    t.mock.method(globalThis, 'fetch', async () => Response.json({ ...server.settings, localPluginActive }))
    store.reload()
    await settle()
    assert.equal(store.read().kind, 'unavailable')
  }
})

test('resolveLocalTargetView distinguishes plugin setup, model download, and model selection', () => {
  assert.deepEqual(resolveLocalTargetView({ localPluginActive: false, localModels: [] }, ''), {
    kind: 'guide', reason: 'needsPlugin', missingSelection: false,
  })
  assert.deepEqual(resolveLocalTargetView({ localPluginActive: undefined, localModels: [] }, 'gone'), {
    kind: 'guide', reason: 'needsPlugin', missingSelection: true,
  })
  assert.deepEqual(resolveLocalTargetView({ localPluginActive: true, localModels: [] }, ''), {
    kind: 'guide', reason: 'needsDownload', missingSelection: false,
  })
  const models = [{ id: 'm1', name: 'Model 1' }]
  assert.deepEqual(resolveLocalTargetView({ localPluginActive: true, localModels: models }, 'm1'), {
    kind: 'select', models, missingSelection: false,
  })
  assert.deepEqual(resolveLocalTargetView({ localPluginActive: true, localModels: models }, 'gone'), {
    kind: 'select', models, missingSelection: true,
  })
})

test('local plugin navigation prefers Universe discovery or unfold and falls back to openBundle', () => {
  assert.equal(canNavigateToLocalPlugin({}), false)
  assert.equal(navigateToLocalPlugin({}, false), false)

  const calls: string[] = []
  const navigation = { openBundle: (pkg: string) => { calls.push(`bundle:${pkg}`) } }
  const uninstalledUniverse = {
    getSnapshot: () => ({ members: [] }),
    openDiscovery: (pkg: string) => { calls.push(`discover:${pkg}`) },
    unfold: (pkg: string) => { calls.push(`unfold:${pkg}`); return true },
  }
  assert.equal(canNavigateToLocalPlugin({ universe: uninstalledUniverse }), true)
  assert.equal(navigateToLocalPlugin({ navigation, universe: uninstalledUniverse }, false), true)
  assert.deepEqual(calls, [`discover:${LOCAL_INSTRUCT_BUNDLE}`])

  calls.length = 0
  const installedUniverse = {
    getSnapshot: () => ({ members: [{ name: LOCAL_INSTRUCT_BUNDLE }] }),
    openDiscovery: (pkg: string) => { calls.push(`discover:${pkg}`) },
    unfold: (pkg: string) => { calls.push(`unfold:${pkg}`); return true },
  }
  assert.equal(navigateToLocalPlugin({ navigation, universe: installedUniverse }, true), true)
  assert.deepEqual(calls, [`unfold:${LOCAL_INSTRUCT_BUNDLE}`])

  calls.length = 0
  const fallbackUniverse = { unfold: () => false }
  assert.equal(navigateToLocalPlugin({ navigation, universe: fallbackUniverse }, true), true)
  assert.deepEqual(calls, [`bundle:${LOCAL_INSTRUCT_BUNDLE}`])

  calls.length = 0
  assert.equal(navigateToLocalPlugin({ navigation }, false), true)
  assert.deepEqual(calls, [`bundle:${LOCAL_INSTRUCT_BUNDLE}`])
})

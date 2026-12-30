import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { DEFAULT_MODEL_CONFIG, DEFAULT_PIPELINE, type ModelConfig } from '../lib/pipeline.js'
import { defaults, resolveLocalTargetView, type Preferences, type Settings } from '../lib/preferences.js'
import { createSettingsStore } from '../lib/settings-store.js'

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
const [acronyms, numerals, model] = DEFAULT_PIPELINE.nodes
const provider = { ...DEFAULT_MODEL_CONFIG, provider: 'test', model: 'm1' }
const local = { ...DEFAULT_MODEL_CONFIG, target: 'local' as const }
function withModel(config: ModelConfig): Preferences['pipeline'] {
  return { version: 1, nodes: [acronyms, numerals, { ...model, config }] }
}
const manual: Preferences = { ...defaults, mode: 'manual', pipeline: withModel(provider) }

/** A Host that keeps settings. `hold` makes the next request wait until it is released. */
function host(t: TestContext, preferences: Preferences) {
  const state = {
    settings: { revision: 1, preferences, macHost: false, appleAvailable: false,
      providers: [{ id: 'test', name: 'Test' }], localSupported: true, localModels: [] } as Settings,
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
  const initial = { ...manual, pipeline: withModel({ ...provider, terms: true }) }
  const server = host(t, initial)
  const { store, ready } = await openStore(t)
  const both = withModel({ ...provider, terms: true, useExamples: true })
  store.edit({ pipeline: both })
  await settle()
  assert.equal(server.writes.length, 0)
  assert.deepEqual(ready().draft.pipeline, both)
  store.discard()
  assert.deepEqual(ready().draft, initial)

  const examples = withModel({ ...provider, useExamples: true })
  store.edit({ pipeline: both })
  store.edit({ pipeline: examples })
  store.agree()
  await settle()
  assert.deepEqual(server.writes, [{ revision: 1, preferences: { ...manual, pipeline: examples },
    consent: 'transcript', examplesConsent: true, termsConsent: false }])

  store.edit({ mode: 'auto' })
  assert.equal(server.writes.length, 1)
  store.agree()
  await settle()
  assert.equal(server.writes.length, 2)

  // Disabling a step preserves its choices. Turning it back on requires fresh consent.
  const selected = examples.nodes[2]
  store.edit({ pipeline: { version: 1, nodes: [acronyms, numerals, { ...selected, enabled: false }] } })
  await settle()
  assert.equal(server.writes[2].consent, undefined)
  assert.deepEqual(server.writes[2].preferences.pipeline.nodes[2].config, selected.config)
  store.edit({ pipeline: { version: 1, nodes: [selected, acronyms, numerals] } })
  await settle()
  assert.equal(server.writes.length, 3)
  store.agree()
  await settle()
  assert.equal(server.writes[3].examplesConsent, true)
})

test('a second call to the same provider needs its own consent, and automatic mode covers both calls', async t => {
  const first = { ...model, config: { ...provider, terms: true } }
  const second = { ...model, id: 'second', config: { ...provider, useExamples: true } }
  const server = host(t, { ...manual, pipeline: { version: 1, nodes: [first] } })
  const { store } = await openStore(t)
  store.edit({ pipeline: { version: 1, nodes: [first, second] } })
  await settle()
  assert.equal(server.writes.length, 0)
  store.agree()
  await settle()
  assert.equal(server.writes[0].examplesConsent, true)
  assert.ok(!server.writes[0].termsConsent, 'the first step is already authorized')
  store.edit({ mode: 'auto' })
  await settle()
  assert.equal(server.writes.length, 1)
  store.agree()
  await settle()
  assert.equal(server.writes[1].termsConsent, true)
  assert.equal(server.writes[1].examplesConsent, true)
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
  store.edit({ pipeline: withModel(local) })
  assert.equal(server.signals.at(-1)!.aborted, true)
  stale()
  // A subsequent quiet refresh updates availability for the same revision without wiping the unsaved draft.
  server.settings = { ...server.settings, localSupported: true, localModels: [{ id: 'qwen', name: 'Qwen' }] }
  focus()
  await settle()
  assert.equal(server.reads, 5)
  assert.deepEqual(ready().draft.pipeline, withModel(local))
  assert.equal(ready().saved.localSupported, true)
  assert.equal(ready().saved.localModels.length, 1)
  // A refresh whose revision moved ahead elsewhere leaves the unsaved draft intact.
  const currentRevision = ready().saved.revision
  server.settings = {
    ...server.settings,
    revision: currentRevision + 1,
    preferences: { ...server.settings.preferences, timeoutMs: 9000 },
    localSupported: false,
    localModels: [],
  }
  store.refresh()
  await settle()
  assert.equal(server.reads, 6)
  assert.deepEqual(ready().draft.pipeline, withModel(local))
  assert.equal(ready().saved.revision, currentRevision)
  assert.equal(ready().saved.localSupported, true)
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
  store.edit({ mode: 'manual', pipeline: withModel(local), timeoutMs: 8000 })
  const stale = server.holdNext()
  store.refresh()
  const signal = server.signals.at(-1)!
  const first = { id: 'a', name: 'First' }
  server.settings = { ...server.settings, localSupported: true, localModels: [first] }
  const finish = server.holdNext()
  store.refreshModels()
  assert.ok(signal.aborted)
  assert.equal(ready().modelRefresh, 'loading')
  const chunked = { ...local, chunkModel: true }
  store.edit({ pipeline: withModel(chunked) })
  stale()
  finish()
  await settle()
  assert.equal(ready().modelRefresh, undefined)
  assert.deepEqual(ready().saved.localModels, [first])
  assert.deepEqual(ready().draft, { ...defaults, pipeline: withModel(chunked), mode: 'manual', timeoutMs: 8000 })
  assert.equal(server.writes.length, 0)
  store.edit({ pipeline: withModel({ ...chunked, model: first.id }) })
  await settle()
  const second = { id: 'b', name: 'Second' }
  server.settings = { ...server.settings, localModels: [second] }
  store.refreshModels()
  await settle()
  assert.deepEqual(ready().draft.pipeline, withModel({ ...chunked, model: first.id }), 'removal never selects a replacement')
  assert.deepEqual(ready().saved.localModels, [second])
  assert.equal(server.writes.length, 1)
  store.edit({ pipeline: withModel({ ...chunked, model: second.id }) })
  await settle()
  assert.deepEqual(server.writes.map(w => w.preferences.pipeline.nodes[2].config.model), ['a', 'b'])
})

test('a failed manager refresh can retry, and a concurrent settings change never overwrites the draft', async t => {
  const server = host(t, manual)
  const { store, ready } = await openStore(t)
  store.edit({ pipeline: withModel(local) })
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
  store.edit({ pipeline: withModel({ ...local, model: 'b' }) })
  assert.equal(server.writes.length, 0)
})

test('unavailable steps stay editable while resuming from original mode', async t => {
  const missing = { ...model, config: { ...local, model: 'gone' } }
  const apple = { ...model, id: 'apple', config: { ...DEFAULT_MODEL_CONFIG, target: 'apple' } }
  const server = host(t, { ...defaults, pipeline: { version: 1, nodes: [acronyms, missing, apple] } })
  const { store, ready } = await openStore(t)
  store.edit({ mode: 'manual' })
  store.edit({ pipeline: { version: 1, nodes: [acronyms, missing] } })
  await settle()
  assert.equal(server.writes.length, 0)
  assert.equal(ready().draft.mode, 'manual')
  store.edit({ pipeline: { version: 1, nodes: [acronyms] } })
  await settle()
  assert.equal(server.writes.length, 1)
  assert.equal(server.writes[0].preferences.mode, 'manual')
})

test('settings validation rejects malformed localSupported values', async t => {
  const server = host(t, manual)
  const { store } = await openStore(t)
  for (const localSupported of ['yes', 1, null, undefined]) {
    t.mock.method(globalThis, 'fetch', async () => Response.json({ ...server.settings, localSupported }))
    store.reload()
    await settle()
    assert.equal(store.read().kind, 'unavailable')
  }
})

test('resolveLocalTargetView distinguishes unsupported hosts, empty downloads, and ready models', () => {
  assert.deepEqual(resolveLocalTargetView({ localSupported: false, localModels: [] }, ''), {
    kind: 'unsupported', missingSelection: false,
  })
  assert.deepEqual(resolveLocalTargetView({ localSupported: false, localModels: [{ id: 'm1', name: 'Model 1' }] }, 'gone'), {
    kind: 'unsupported', missingSelection: true,
  })
  assert.deepEqual(resolveLocalTargetView({ localSupported: true, localModels: [] }, ''), {
    kind: 'needsDownload', missingSelection: false,
  })
  const models = [{ id: 'm1', name: 'Model 1' }]
  assert.deepEqual(resolveLocalTargetView({ localSupported: true, localModels: models }, 'm1'), {
    kind: 'select', models, missingSelection: false,
  })
  assert.deepEqual(resolveLocalTargetView({ localSupported: true, localModels: models }, 'gone'), {
    kind: 'select', models, missingSelection: true,
  })
})

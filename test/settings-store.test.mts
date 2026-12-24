import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { DEFAULT_PIPELINE } from '../lib/pipeline.js'
import { defaults, disclosures, type Preferences, type Settings } from '../lib/preferences.js'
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
  focus()
  await settle()
  assert.equal(server.reads, 4)
  assert.equal(ready().draft.target, 'local')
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

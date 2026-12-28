import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test, type TestContext } from 'node:test'
import {
  createTestContext,
  installDomEnvironment,
  loadClientBundle,
} from '@miorin/dsh-plugin-test-kit'
import { defaults, LOCAL_INSTRUCT_BUNDLE, type Settings } from '../lib/preferences.js'
import { createSettingsStore, type SettingsStore } from '../lib/settings-store.js'

const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
const clientUrl = new URL('../' + manifest.exports['./client'], import.meta.url)

const basePrefs = { ...defaults, mode: 'manual' as const, provider: 'test', model: 'm1' }
const tFn = (key: string) => key

async function flush(rounds = 4) {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise<void>(resolve => setImmediate(resolve))
  }
}

function setupPanel(t: TestContext) {
  const dom = installDomEnvironment({ fromUrl: import.meta.url, url: 'http://fixture/' })
  const bundle = loadClientBundle(clientUrl, { expectedId: manifest.name })
  const ctx = createTestContext()
  bundle.plugin.apply(ctx)
  const entry = ctx.slots.require('plugins.bundle.config')
  assert.equal(entry.options.key, manifest.name)
  const roots = bundle.createRootManager()
  const act = <T,>(fn: () => T): T => roots.act(fn)
  const actAsync = async (fn: () => Promise<void> | void) => {
    await bundle.react.act!(async () => {
      await fn()
    })
  }

  const cleanups: Array<() => void> = []
  const trackCleanup = (fn: () => void) => { cleanups.push(fn) }

  t.after(() => {
    for (const fn of cleanups.reverse()) fn()
    roots.unmountAll()
    ctx.disposeSync()
    ctx.assertClean()
    dom.restore()
  })

  function mount(view: 'page' | 'summary' = 'page', store?: SettingsStore) {
    roots.unmountAll()
    const mounted = roots.mountSlot(entry, {
      ownerProps: { view, t: tFn, ...(store && { store }) },
    })
    return mounted.container
  }

  async function openStore(settings: Settings) {
    t.mock.method(globalThis, 'fetch', async () => Response.json(settings))
    const store = createSettingsStore()
    trackCleanup(store.open())
    await flush()
    return store
  }

  return { dom, bundle, ctx, roots, act, actAsync, mount, openStore, trackCleanup }
}

function tablistOf(root: ParentNode, label: string): HTMLElement | null {
  return root.querySelector<HTMLElement>(`[role="tablist"][aria-label="${label}"]`)
}

function tabsOf(root: ParentNode, label: string): HTMLButtonElement[] {
  const list = tablistOf(root, label)
  return list ? [...list.querySelectorAll<HTMLButtonElement>('[role="tab"]')] : []
}

function clickButton(act: <T>(fn: () => T) => T, button: HTMLButtonElement | null | undefined) {
  assert.ok(button, 'expected button to exist')
  act(() => { button.click() })
}

function findButtonByText(root: ParentNode, text: string): HTMLButtonElement | undefined {
  return [...root.querySelectorAll<HTMLButtonElement>('button')].find(btn => btn.textContent?.includes(text))
}

function findSwitchByLabel(root: ParentNode, label: string): HTMLButtonElement | null {
  return root.querySelector<HTMLButtonElement>(`[role="switch"][aria-label="${label}"]`)
}

test('settings panel handles summary view, loading state, unavailable retry, and mode switching', async t => {
  const h = setupPanel(t)
  assert.ok(!h.mount('summary').firstElementChild)

  const initial = Promise.withResolvers<Response>()
  let calls = 0
  t.mock.method(globalThis, 'fetch', async () => {
    calls += 1
    if (calls === 1) return initial.promise
    if (calls === 2) return new Response(null, { status: 503 })
    return Response.json({
      revision: 1,
      preferences: { ...defaults, mode: 'raw' },
      macHost: false,
      appleAvailable: false,
      providers: [{ id: 'test', name: 'Test' }],
      localPluginActive: false,
      localModels: [],
    } satisfies Settings)
  })

  const store = createSettingsStore()
  h.trackCleanup(store.open())
  const container = h.mount('page', store)
  assert.match(container.textContent ?? '', /loading/)
  assert.ok(!tablistOf(container, 'title'))

  // Initial load fails -> unavailable + retry button
  await h.actAsync(async () => {
    initial.resolve(new Response(null, { status: 503 }))
    await flush()
  })
  // Trigger reload after first failure resolves via a second failing call, then succeed on third.
  assert.match(container.textContent ?? '', /unavailable/)
  clickButton(h.act, findButtonByText(container, 'retry'))
  await h.actAsync(async () => { await flush() })
  assert.match(container.textContent ?? '', /unavailable/)
  clickButton(h.act, findButtonByText(container, 'retry'))
  await h.actAsync(async () => { await flush() })

  // Raw mode hides pipeline editor and LLM polish controls.
  assert.deepEqual(tabsOf(container, 'title').map(el => el.textContent), ['raw', 'manual', 'auto'])
  assert.ok(!container.querySelector('.tm-node-card'))
  assert.ok(!tablistOf(container, 'runsOn'))

  // Switch to manual mode -> pipeline steps and LLM polish controls appear.
  clickButton(h.act, tabsOf(container, 'title').find(el => el.textContent === 'manual'))
  assert.ok(container.querySelector('.tm-node-card'))
  assert.ok(tablistOf(container, 'runsOn'))

  // Switch to auto mode, then back to raw -> hides pipeline & LLM controls again.
  clickButton(h.act, tabsOf(container, 'title').find(el => el.textContent === 'auto'))
  assert.equal(tabsOf(container, 'title').find(el => el.textContent === 'auto')?.getAttribute('aria-selected'), 'true')
  clickButton(h.act, tabsOf(container, 'title').find(el => el.textContent === 'raw'))
  assert.ok(!container.querySelector('.tm-node-card'))
  assert.ok(!tablistOf(container, 'runsOn'))
})

test('settings panel handles provider/model selection, terms & examples toggles, consent modal, and pipeline steps', async t => {
  const h = setupPanel(t)
  const savedPosts: Record<string, unknown>[] = []
  let current: Settings = {
    revision: 1,
    preferences: { ...defaults, mode: 'raw', target: 'provider', provider: '', model: '' },
    macHost: false,
    appleAvailable: false,
    providers: [
      { id: 'alpha', name: 'Alpha' },
      { id: 'beta', name: 'Beta' },
    ],
    localPluginActive: false,
    localModels: [],
  }
  t.mock.method(globalThis, 'fetch', async (url: string | URL, init?: RequestInit) => {
    const parsed = new URL(String(url))
    if (parsed.pathname === '/api/dictation-refine/models') {
      const provider = parsed.searchParams.get('provider')
      return Response.json({
        models: provider === 'alpha'
          ? [{ id: 'a1', name: 'Alpha One' }, { id: 'a2', name: 'Alpha Two' }]
          : [{ id: 'b1', name: 'Beta One' }],
      })
    }
    if (parsed.pathname === '/api/dictation-refine/settings' && init?.method === 'POST') {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>
      savedPosts.push(body)
      current = { ...current, revision: current.revision + 1, preferences: body.preferences as Settings['preferences'] }
      return Response.json(current)
    }
    return Response.json(current)
  })

  const store = createSettingsStore()
  h.trackCleanup(store.open())
  let container!: HTMLDivElement
  await h.actAsync(async () => {
    container = h.mount('page', store)
    await flush()
  })

  // Switch from raw to manual so provider/model menus appear.
  clickButton(h.act, tabsOf(container, 'title').find(el => el.textContent === 'manual'))

  // Open service menu and pick Alpha.
  clickButton(h.act, container.querySelector<HTMLButtonElement>('button[aria-label="service · choose"]'))
  const alphaItem = [...container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(el => el.textContent === 'Alpha')
  await h.actAsync(async () => {
    clickButton(h.act, alphaItem)
    await flush()
  })

  // Open model menu and pick Alpha One.
  clickButton(h.act, container.querySelector<HTMLButtonElement>('button[aria-label="model · choose"]'))
  const modelItem = [...container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(el => el.textContent === 'Alpha One')
  clickButton(h.act, modelItem)

  // Consent modal appears; canceling drops the pending draft back to raw mode.
  let dialog = container.querySelector<HTMLElement>('[role="dialog"]')
  assert.ok(dialog)
  assert.match(dialog.textContent ?? '', /manualConsent/)
  clickButton(h.act, findButtonByText(dialog, 'cancel'))
  assert.ok(!container.querySelector('[role="dialog"]'))

  // Switch back to manual, re-select Alpha + Alpha One, toggle terms & examples, then agree.
  clickButton(h.act, tabsOf(container, 'title').find(el => el.textContent === 'manual'))
  clickButton(h.act, container.querySelector<HTMLButtonElement>('button[aria-label="service · choose"]'))
  await h.actAsync(async () => {
    clickButton(h.act, [...container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(el => el.textContent === 'Alpha'))
    await flush()
  })
  clickButton(h.act, container.querySelector<HTMLButtonElement>('button[aria-label="model · choose"]'))
  clickButton(h.act, [...container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(el => el.textContent === 'Alpha One'))

  const termsSwitch = findSwitchByLabel(container, 'terms')
  const examplesSwitch = findSwitchByLabel(container, 'examples')
  assert.ok(termsSwitch && examplesSwitch)
  clickButton(h.act, termsSwitch)
  clickButton(h.act, examplesSwitch)
  assert.equal(termsSwitch.getAttribute('aria-checked'), 'true')
  assert.equal(examplesSwitch.getAttribute('aria-checked'), 'true')

  dialog = container.querySelector<HTMLElement>('[role="dialog"]')
  assert.ok(dialog)
  assert.match(dialog.textContent ?? '', /termsHint/)
  assert.match(dialog.textContent ?? '', /examplesHint/)
  await h.actAsync(async () => {
    clickButton(h.act, findButtonByText(dialog, 'agree'))
    await flush()
  })
  assert.ok(!container.querySelector('[role="dialog"]'))
  assert.equal(savedPosts.length, 1)
  assert.equal(savedPosts[0].consent, 'transcript')
  assert.equal(savedPosts[0].termsConsent, true)
  assert.equal(savedPosts[0].examplesConsent, true)

  // Disabling all active pipeline steps triggers noActivePass alert feedback; cancel restores it.
  const stepSwitches = [...container.querySelectorAll<HTMLButtonElement>('.tm-node-card [role="switch"]')]
  assert.ok(stepSwitches.length > 0)
  for (const sw of stepSwitches) {
    if (sw.getAttribute('aria-checked') === 'true') clickButton(h.act, sw)
  }
  assert.match(container.textContent ?? '', /noActivePass/)
  assert.ok(!tablistOf(container, 'runsOn'))
  clickButton(h.act, findButtonByText(container, 'cancel'))
  assert.ok(tablistOf(container, 'runsOn'))
})

test('settings panel reflects Apple Intelligence availability, local guidance, and optional plugin navigation', async t => {
  const h = setupPanel(t)
  const navCalls: string[] = []
  h.ctx.setService('pluginNavigation', { openBundle: (pkg: string) => { navCalls.push(`bundle:${pkg}`) } })

  // 1. Non-Mac with empty localModels still shows ['local', 'provider'] in runsOn.
  const nonMacStore = await h.openStore({
    revision: 1,
    preferences: basePrefs,
    macHost: false,
    appleAvailable: false,
    providers: [{ id: 'test', name: 'Test' }],
    localPluginActive: false,
    localModels: [],
  })
  const nonMacEl = h.mount('page', nonMacStore)
  assert.deepEqual(tabsOf(nonMacEl, 'runsOn').map(el => el.textContent), ['local', 'provider'])
  h.roots.unmountAll()

  // 2. Mac with unavailable Apple Intelligence disables the Apple tab and explains why.
  const macStore = await h.openStore({
    revision: 1,
    preferences: basePrefs,
    macHost: true,
    appleAvailable: false,
    appleReason: 'notEnabled',
    providers: [{ id: 'test', name: 'Test' }],
    localPluginActive: false,
    localModels: [],
  })
  const macEl = h.mount('page', macStore)
  const macTabs = tabsOf(macEl, 'runsOn')
  assert.deepEqual(macTabs.map(el => el.textContent), ['apple', 'local', 'provider'])
  assert.equal(macTabs[0].disabled, true)
  assert.equal(macTabs[0].title, 'appleNotEnabled')

  // Switching to local shows plugin setup guidance and opens Local Instruct Models bundle.
  clickButton(h.act, macTabs[1])
  assert.match(macEl.textContent ?? '', /localPending/)
  assert.match(macEl.textContent ?? '', /localNeedsPlugin/)
  assert.doesNotMatch(macEl.textContent ?? '', /missingModel/)
  clickButton(h.act, findButtonByText(macEl, 'openLocalPlugin'))
  assert.deepEqual(navCalls, [`bundle:${LOCAL_INSTRUCT_BUNDLE}`])
  h.roots.unmountAll()

  // Available Apple Intelligence enables the Apple tab and displays appleHint.
  const appleReadyStore = await h.openStore({
    revision: 1,
    preferences: { ...basePrefs, target: 'apple' },
    macHost: true,
    appleAvailable: true,
    providers: [{ id: 'test', name: 'Test' }],
    localPluginActive: false,
    localModels: [],
  })
  const appleReadyEl = h.mount('page', appleReadyStore)
  assert.equal(tabsOf(appleReadyEl, 'runsOn')[0].disabled, false)
  assert.match(appleReadyEl.textContent ?? '', /appleHint/)

  // 3. With localPluginActive: true and no downloaded models, shows download guidance and uses Universe when present.
  const universeCalls: string[] = []
  h.act(() => {
    h.ctx.setService('atlasUniverse', {
      getSnapshot: () => ({ members: [{ name: LOCAL_INSTRUCT_BUNDLE }] }),
      unfold: (pkg: string) => {
        universeCalls.push(`unfold:${pkg}`)
        return true
      },
    })
  })
  const activeEmptyStore = await h.openStore({
    revision: 1,
    preferences: basePrefs,
    macHost: false,
    appleAvailable: false,
    providers: [{ id: 'test', name: 'Test' }],
    localPluginActive: true,
    localModels: [],
  })
  let activeEmptyEl!: HTMLDivElement
  await h.actAsync(async () => {
    activeEmptyEl = h.mount('page', activeEmptyStore)
    await flush()
  })
  h.act(() => { activeEmptyStore.edit({ target: 'local', provider: '', model: '' }) })
  assert.match(activeEmptyEl.textContent ?? '', /localNeedsDownload/)
  assert.doesNotMatch(activeEmptyEl.textContent ?? '', /localNeedsPlugin/)
  clickButton(h.act, findButtonByText(activeEmptyEl, 'openLocalPlugin'))
  assert.deepEqual(universeCalls, [`unfold:${LOCAL_INSTRUCT_BUNDLE}`])

  // 4. The model plugin supplies the dialog even when Universe is present. A ready model never replaces management.
  h.act(() => { h.ctx.setService('localInstructModels', { Dialog: () => null }) })
  const localRow = (store: SettingsStore) => {
    const page = h.mount('page', store)
    const row = page.querySelector<HTMLElement>('[role="group"][aria-label="localModel"]')
    assert.ok(row)
    const manage = row.querySelector<HTMLButtonElement>('button[aria-haspopup="dialog"]')
    assert.ok(manage)
    assert.match(manage.textContent ?? '', /manageModels/)
    assert.doesNotMatch(page.textContent ?? '', /openLocalPlugin/)
    return { page, row }
  }

  const empty = localRow(activeEmptyStore)
  assert.ok(findButtonByText(empty.row, 'cancel'))
  const pendingItem = [...empty.page.querySelectorAll<HTMLElement>('.knobs-item')]
    .find(el => (el.textContent ?? '').includes('localPending'))
  assert.ok(pendingItem)
  assert.match(pendingItem.textContent ?? '', /localModel/)

  const readyStore = await h.openStore({
    revision: 1,
    preferences: { ...defaults, mode: 'manual', target: 'local', model: 'first' },
    macHost: false,
    appleAvailable: false,
    providers: [],
    localPluginActive: true,
    localModels: [{ id: 'first', name: 'First' }],
  })
  const ready = localRow(readyStore)
  assert.match(ready.row.textContent ?? '', /First/)
  assert.doesNotMatch(ready.page.textContent ?? '', /localPending/)
  assert.ok(!findButtonByText(ready.row, 'cancel'))

  h.act(() => { h.ctx.removeService('localInstructModels') })
  assert.match(ready.page.textContent ?? '', /openLocalPlugin/)
})

test('settings panel surfaces save failures and locks controls on 409 conflicts until reload', async t => {
  const h = setupPanel(t)
  let postStatus = 500
  let getRevision = 1
  const settings = (): Settings => ({
    revision: getRevision,
    preferences: { ...defaults, mode: 'manual', target: 'local', model: 'first', terms: false },
    macHost: false,
    appleAvailable: false,
    providers: [{ id: 'test', name: 'Test' }],
    localPluginActive: true,
    localModels: [{ id: 'first', name: 'First' }],
  })
  t.mock.method(globalThis, 'fetch', async (url: string | URL, init?: RequestInit) => {
    if (new URL(String(url)).pathname === '/api/dictation-refine/settings' && init?.method === 'POST') {
      return new Response(null, { status: postStatus })
    }
    return Response.json(settings())
  })

  const store = createSettingsStore()
  h.trackCleanup(store.open())
  let container!: HTMLDivElement
  await h.actAsync(async () => {
    container = h.mount('page', store)
    await flush()
  })

  // HTTP 500 surfaces saveFailed and reverts the switch.
  const termsSwitch = findSwitchByLabel(container, 'terms')
  assert.ok(termsSwitch)
  await h.actAsync(async () => {
    clickButton(h.act, termsSwitch)
    await flush()
  })
  assert.match(container.textContent ?? '', /saveFailed/)
  assert.equal(findSwitchByLabel(container, 'terms')?.getAttribute('aria-checked'), 'false')

  // HTTP 409 surfaces conflict, locks controls, and retry reloads revision 2.
  postStatus = 409
  getRevision = 2
  await h.actAsync(async () => {
    clickButton(h.act, findSwitchByLabel(container, 'terms'))
    await flush()
  })
  assert.match(container.textContent ?? '', /conflict/)
  assert.equal(findSwitchByLabel(container, 'terms')?.disabled, true)
  await h.actAsync(async () => {
    clickButton(h.act, findButtonByText(container, 'retry'))
    await flush()
  })
  assert.doesNotMatch(container.textContent ?? '', /conflict/)
  assert.equal(findSwitchByLabel(container, 'terms')?.disabled, false)
})

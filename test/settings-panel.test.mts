import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test, type TestContext } from 'node:test'
import {
  createTestContext,
  installDomEnvironment,
  loadClientBundle,
} from '@miorin/dsh-plugin-test-kit'
import { DEFAULT_MODEL_CONFIG, DEFAULT_PIPELINE, LIGHT_WHISPER_ID, type ModelConfig } from '../lib/pipeline.js'
import { defaults, type Preferences, type Settings } from '../lib/preferences.js'
import { createSettingsStore, type SettingsStore } from '../lib/settings-store.js'

const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
const clientUrl = new URL('../' + manifest.exports['./client'], import.meta.url)

function manualWith(config: ModelConfig): Preferences {
  const [acronyms, numerals, model] = DEFAULT_PIPELINE.nodes
  return { ...defaults, mode: 'manual', pipeline: { version: 1, nodes: [acronyms, numerals, { ...model, config }] } }
}
const basePrefs = manualWith({ ...DEFAULT_MODEL_CONFIG, provider: 'test', model: 'm1' })
const local = { ...DEFAULT_MODEL_CONFIG, target: 'local' as const }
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
      localSupported: false,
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
    preferences: defaults,
    macHost: false,
    appleAvailable: false,
    providers: [
      { id: 'alpha', name: 'Alpha' },
      { id: 'beta', name: 'Beta' },
    ],
    localSupported: false,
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
  const modelStep = container.querySelector<HTMLElement>('[data-morphism-id="llm-polish"]')
  assert.ok(modelStep && tablistOf(modelStep, 'runsOn'))
  clickButton(h.act, modelStep.querySelector<HTMLButtonElement>('button[aria-label="service · choose"]'))
  const alphaItem = [...container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(el => el.textContent === 'Alpha')
  await h.actAsync(async () => {
    clickButton(h.act, alphaItem)
    await flush()
  })

  // Open model menu and pick Alpha One.
  clickButton(h.act, modelStep.querySelector<HTMLButtonElement>('button[aria-label="model · choose"]'))
  const modelItem = [...container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(el => el.textContent === 'Alpha One')
  clickButton(h.act, modelItem)

  // Consent modal appears; canceling drops the pending draft back to raw mode.
  let dialog = container.querySelector<HTMLElement>('[role="dialog"]')
  assert.ok(dialog)
  assert.match(dialog.textContent ?? '', /manualConsent/)
  assert.match(dialog.textContent ?? '', /beforeModel/)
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
  assert.deepEqual(current.preferences, manualWith({ ...DEFAULT_MODEL_CONFIG, provider: 'alpha', model: 'a1',
    terms: true, useExamples: true }))

  // Disabling all active pipeline steps triggers noActivePass alert feedback; cancel restores it.
  const stepSwitches = [...container.querySelectorAll<HTMLButtonElement>('.tm-node-header [role="switch"]')]
  assert.equal(stepSwitches.length, 3)
  for (const sw of stepSwitches) {
    if (sw.getAttribute('aria-checked') === 'true') clickButton(h.act, sw)
  }
  const corrections = findSwitchByLabel(container, 'dictationCorrections')
  assert.equal(corrections?.getAttribute('aria-checked'), 'true')
  assert.doesNotMatch(container.textContent ?? '', /noActivePass/)
  clickButton(h.act, corrections)
  assert.match(container.textContent ?? '', /noActivePass/)
  assert.ok(!tablistOf(container, 'runsOn'))
  await h.actAsync(async () => {
    clickButton(h.act, findButtonByText(container, 'cancel'))
    await flush()
  })
  assert.ok(tablistOf(container, 'runsOn'))
})

test('settings panel reflects Apple Intelligence availability and built-in local model management', async t => {
  const h = setupPanel(t)
  if (!('scrollIntoView' in Element.prototype)) {
    const proto = Element.prototype
    Object.defineProperty(proto, 'scrollIntoView', { value: () => {}, configurable: true })
    h.trackCleanup(() => { Reflect.deleteProperty(proto, 'scrollIntoView') })
  }

  // 1. Non-Mac with empty localModels still shows ['local', 'provider'] in runsOn.
  const nonMacStore = await h.openStore({
    revision: 1,
    preferences: basePrefs,
    macHost: false,
    appleAvailable: false,
    providers: [{ id: 'test', name: 'Test' }],
    localSupported: false,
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
    localSupported: false,
    localModels: [],
  })
  const macEl = h.mount('page', macStore)
  const macTabs = tabsOf(macEl, 'runsOn')
  assert.deepEqual(macTabs.map(el => el.textContent), ['apple', 'local', 'provider'])
  assert.equal(macTabs[0].disabled, true)
  assert.equal(macTabs[0].title, 'appleNotEnabled')

  // Switching to local on an unsupported host shows localUnsupported and cancel without a manage button.
  clickButton(h.act, macTabs[1])
  assert.match(macEl.textContent ?? '', /localUnsupported/)
  assert.doesNotMatch(macEl.textContent ?? '', /missingModel|manageModels|openLocalPlugin/)
  assert.ok(findButtonByText(macEl, 'cancel'))
  h.roots.unmountAll()

  // Available Apple Intelligence enables the Apple tab and displays appleHint.
  const appleReadyStore = await h.openStore({
    revision: 1,
    preferences: manualWith({ ...DEFAULT_MODEL_CONFIG, target: 'apple' }),
    macHost: true,
    appleAvailable: true,
    providers: [{ id: 'test', name: 'Test' }],
    localSupported: false,
    localModels: [],
  })
  const appleReadyEl = h.mount('page', appleReadyStore)
  assert.equal(tabsOf(appleReadyEl, 'runsOn')[0].disabled, false)
  assert.match(appleReadyEl.textContent ?? '', /appleHint/)

  // 3. With localSupported: true and no downloaded models, shows download guidance and opens the built-in dialog.
  const catalogReply = {
    supported: true,
    engine: 'gguf',
    engines: ['gguf'],
    accelerator: 'cpu',
    runtime: 'ready',
    idleTimeoutMs: 180_000,
    storedBytes: 0,
    models: [
      { id: 'raccoon-0.6b-v1.2', name: 'Raccoon 0.6B v1.2', engine: 'gguf', profile: 'raccoon', bytes: 444_414_912, phase: 'missing', received: 0, removable: false, warm: false },
      { id: 'dictation-polish-0.6b-v8b', name: 'Dictation Polish 0.6B v8b', engine: 'gguf', profile: 'dictationPolish', bytes: 639_446_880, phase: 'missing', received: 0, removable: false, warm: false },
      { id: 'light-whisper-itn-r2', name: 'Light Whisper ITN r2', engine: 'gguf', profile: 'lightWhisper', bytes: 639_446_720, phase: 'missing', received: 0, removable: false, warm: false },
    ],
  }
  const settingsReply: Settings = {
    revision: 1,
    preferences: basePrefs,
    macHost: false,
    appleAvailable: false,
    providers: [{ id: 'test', name: 'Test' }],
    localSupported: true,
    localModels: [],
  }
  let settingsReads = 0
  t.mock.method(globalThis, 'fetch', async (url: string | URL) => {
    const pathname = new URL(String(url)).pathname
    if (pathname === '/api/dictation-refine/local-models') return Response.json(catalogReply)
    settingsReads += 1
    return Response.json(settingsReply)
  })
  const activeEmptyStore = createSettingsStore()
  h.trackCleanup(activeEmptyStore.open())
  let activeEmptyEl!: HTMLDivElement
  await h.actAsync(async () => {
    activeEmptyEl = h.mount('page', activeEmptyStore)
    await flush()
  })
  assert.ok(!findButtonByText(activeEmptyEl, 'manageModels'))
  await h.actAsync(async () => {
    clickButton(h.act, tabsOf(activeEmptyEl, 'runsOn').find(el => el.textContent === 'local'))
    await flush()
  })
  assert.match(activeEmptyEl.textContent ?? '', /localNeedsDownload/)
  assert.match(activeEmptyEl.textContent ?? '', /localPending/)

  const emptyRow = activeEmptyEl.querySelector<HTMLElement>('[role="group"][aria-label="localModel"]')
  assert.ok(emptyRow)
  const manage = emptyRow.querySelector<HTMLButtonElement>('button[aria-haspopup="dialog"]')
  assert.ok(manage)
  assert.match(manage.textContent ?? '', /manageModels/)
  assert.ok(findButtonByText(emptyRow, 'cancel'))

  const readsBeforeOpen = settingsReads
  await h.actAsync(async () => {
    manage.click()
    await flush()
  })
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]')
  assert.ok(dialog)
  assert.match(dialog.textContent ?? '', /Raccoon 0\.6B v1\.2/)
  assert.match(dialog.textContent ?? '', /nonCommercial/)
  assert.match(dialog.textContent ?? '', /CC BY-NC 4\.0/)
  assert.match(dialog.textContent ?? '', /Dictation Polish 0\.6B v8b/)
  assert.match(dialog.textContent ?? '', /Light Whisper ITN r2.*lightWhisper/)
  assert.ok(!tablistOf(dialog, 'localEngine'))
  assert.ok(tablistOf(dialog, 'localIdleUnload'))
  await h.actAsync(async () => {
    clickButton(h.act, findButtonByText(dialog, 'backToSelection'))
    await flush()
  })
  assert.ok(!document.querySelector('[role="dialog"]'))
  assert.equal(settingsReads, readsBeforeOpen + 1)

  // 4. A ready model stays selectable while Manage models remains available.
  const readyStore = await h.openStore({
    revision: 1,
    preferences: manualWith({ ...local, model: 'first' }),
    macHost: false,
    appleAvailable: false,
    providers: [],
    localSupported: true,
    localModels: [{ id: 'first', name: 'First' }],
  })
  const readyPage = h.mount('page', readyStore)
  const readyRow = readyPage.querySelector<HTMLElement>('[role="group"][aria-label="localModel"]')
  assert.ok(readyRow)
  assert.ok(readyRow.querySelector('button[aria-haspopup="dialog"]'))
  assert.match(readyRow.textContent ?? '', /First/)
  assert.doesNotMatch(readyPage.textContent ?? '', /localPending/)
  assert.ok(!findButtonByText(readyRow, 'cancel'))
})

test('repeated model steps edit, collapse, move and remove independently, sharing only the wait limit', async t => {
  const h = setupPanel(t)
  const polish = { id: 'dictation-polish-0.6b-v8b', name: 'Dictation Polish 0.6B v8b' }
  const itn = { id: LIGHT_WHISPER_ID, name: 'Light Whisper ITN r2' }
  const settings: Settings = {
    revision: 1, macHost: false, appleAvailable: false, providers: [], localSupported: true,
    preferences: manualWith({ ...local, model: polish.id, terms: true }),
    localModels: [polish, itn],
  }
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init?: RequestInit) => {
    if (init?.method === 'POST') {
      settings.preferences = JSON.parse(String(init.body)).preferences
      settings.revision++
    }
    return Response.json(settings)
  })
  const store = createSettingsStore()
  h.trackCleanup(store.open())
  await flush()
  const page = h.mount('page', store)
  const click = (button: HTMLButtonElement | null | undefined) => h.actAsync(async () => {
    clickButton(h.act, button)
    await flush()
  })
  const options = () => [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')]
  const pick = (name: string) => click(options().find(item => item.textContent === name))
  const nodes = () => settings.preferences.pipeline.nodes
  const original = nodes()[2]
  await click(page.querySelector('.tm-pipeline-add button'))
  assert.deepEqual(options().map(option => option.textContent).sort(), ['acronyms', 'llmPolish', 'numerals'])
  await pick('llmPolish')
  const steps = page.querySelectorAll<HTMLElement>('[data-morphism-id="llm-polish"]')
  assert.equal(steps.length, 2)
  const [first, second] = steps
  assert.notEqual(first.dataset.nodeId, second.dataset.nodeId)
  assert.ok(tablistOf(first, 'runsOn') && tablistOf(second, 'runsOn'))
  assert.ok(!findSwitchByLabel(second, 'terms'))
  await click(page.querySelector('.tm-pipeline-add button'))
  await pick('llmPolish')
  const third = page.querySelector<HTMLElement>('.tm-node-card:last-child')!
  await click(tabsOf(third, 'runsOn').find(el => el.textContent === 'local'))
  await click(findButtonByText(third, 'cancel'))
  assert.ok(!page.contains(third) && page.contains(second), 'cancel only removes the unfinished local step')
  assert.ok(!findButtonByText(second, 'manageModels'))
  await click(tabsOf(second, 'runsOn').find(el => el.textContent === 'local'))
  assert.equal(settings.revision, 1, 'an incomplete step stays in the draft')
  await click(second.querySelector('[aria-label="localModel"] .dr-select'))
  await pick(polish.name)
  await click(findSwitchByLabel(second, 'chunkModel'))
  await click(findSwitchByLabel(second, 'examples'))
  assert.deepEqual(nodes()[2], original)
  assert.deepEqual(nodes()[3].config, { ...local, model: polish.id, useExamples: true, chunkModel: true })
  assert.equal(page.querySelectorAll('input[type="number"]').length, 1)
  await click(first.querySelector('.tm-node-toggle'))
  assert.ok(!tablistOf(first, 'runsOn'))
  assert.ok(tablistOf(second, 'runsOn'))
  await click(second.querySelector('[aria-label="localModel"] .dr-select'))
  await pick(itn.name)
  assert.deepEqual(nodes()[3].config, { ...local, model: itn.id, chunkModel: true })
  assert.ok(!findSwitchByLabel(second, 'examples'))
  await click(first.querySelector('.tm-node-header [role="switch"]'))
  assert.deepEqual(nodes()[2], { ...original, enabled: false })
  assert.ok(tablistOf(second, 'runsOn'))
  assert.ok(page.querySelector('.tm-pipeline-add button'))

  // A muted step can move past its sibling without being re-enabled or losing its choices.
  const grip = first.querySelector<HTMLButtonElement>('.dr-grip')!
  grip.scrollIntoView = () => {}
  grip.focus()
  const down = () => grip.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
  const previous = nodes()
  const revision = settings.revision
  await h.actAsync(async () => { down(); await flush() })
  assert.deepEqual(nodes(), [previous[0], previous[1], previous[3], previous[2]])
  assert.ok(document.activeElement === grip)
  await h.actAsync(async () => { down(); await flush() })
  assert.equal(settings.revision, revision + 1)
  await click(second.querySelector('.dr-more'))
  assert.equal(options().length, 1)
  await click(options()[0])
  assert.deepEqual(nodes(), previous.slice(0, 3))
})

test('settings panel surfaces save failures and locks controls on 409 conflicts until reload', async t => {
  const h = setupPanel(t)
  let postStatus = 500
  let getRevision = 1
  const settings = (): Settings => ({
    revision: getRevision,
    preferences: manualWith({ ...local, model: 'first' }),
    macHost: false,
    appleAvailable: false,
    providers: [{ id: 'test', name: 'Test' }],
    localSupported: true,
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
  assert.ok(!container.querySelector('.dr-grip'))
  await h.actAsync(async () => {
    clickButton(h.act, findButtonByText(container, 'retry'))
    await flush()
  })
  assert.doesNotMatch(container.textContent ?? '', /conflict/)
  assert.equal(findSwitchByLabel(container, 'terms')?.disabled, false)
})

test('local models dialog displays engine switcher on multi-engine hosts and prepares MLX models', async t => {
  const h = setupPanel(t)
  const sent: Record<string, unknown>[] = []
  let activeEngine: 'gguf' | 'mlx' = 'gguf'
  t.mock.method(globalThis, 'fetch', async (url: string | URL, init?: RequestInit) => {
    const pathname = new URL(String(url)).pathname
    if (pathname === '/api/dictation-refine/local-models') {
      if (init?.method === 'POST') {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>
        sent.push(body)
        if (body.action === 'engine' && (body.engine === 'gguf' || body.engine === 'mlx')) activeEngine = body.engine
      }
      return Response.json(activeEngine === 'gguf'
        ? {
            supported: true,
            engine: 'gguf',
            engines: ['gguf', 'mlx'],
            accelerator: 'metal',
            runtime: 'ready',
            idleTimeoutMs: 180_000,
            storedBytes: 0,
            models: [
              { id: 'raccoon-0.6b-v1.2', name: 'Raccoon 0.6B v1.2', engine: 'gguf', profile: 'raccoon', bytes: 444_414_912, phase: 'missing', received: 0, removable: false, warm: false },
            ],
          }
        : {
            supported: true,
            engine: 'mlx',
            engines: ['gguf', 'mlx'],
            accelerator: 'metal',
            runtime: 'required',
            idleTimeoutMs: 180_000,
            storedBytes: 685_656_195,
            models: [
              { id: 'agenticasr-refiner-1b-mlx', name: 'AgenticASR Refiner 1B (MLX)', engine: 'mlx', profile: 'agenticAsr', bytes: 685_656_195, phase: 'unprepared', received: 685_656_195, removable: true, warm: false },
            ],
          })
    }
    return Response.json({
      revision: 1,
      preferences: manualWith({ ...local, model: 'raccoon-0.6b-v1.2' }),
      macHost: true,
      appleAvailable: false,
      providers: [],
      localSupported: true,
      localModels: [{ id: 'raccoon-0.6b-v1.2', name: 'Raccoon 0.6B v1.2' }],
    })
  })
  const store = createSettingsStore()
  h.trackCleanup(store.open())
  let page!: HTMLDivElement
  await h.actAsync(async () => {
    page = h.mount('page', store)
    await flush()
  })
  await h.actAsync(async () => {
    clickButton(h.act, page.querySelector<HTMLButtonElement>('button[aria-haspopup="dialog"]'))
    await flush()
  })
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]')
  assert.ok(dialog)
  const engineTabs = tabsOf(dialog, 'localEngine')
  assert.deepEqual(engineTabs.map(el => el.textContent), ['localEngineGguf', 'localEngineMlx'])
  await h.actAsync(async () => {
    clickButton(h.act, engineTabs[1])
    await flush()
  })
  assert.deepEqual(sent, [{ action: 'engine', engine: 'mlx' }])
  assert.match(dialog.textContent ?? '', /AgenticASR Refiner 1B \(MLX\)/)
  assert.match(dialog.textContent ?? '', /localUnprepared/)
  assert.ok(findButtonByText(dialog, 'localPrepare'))
})

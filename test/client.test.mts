import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import { defaults, type Preferences } from '../lib/preferences.js'
import { DEFAULT_PIPELINE } from '../lib/pipeline.js'
import type { forEditor } from '../lib/passage.js'
const primitives = '@deepseek-ai/dsh-client-ui-primitives'
const require = createRequire(import.meta.url)
const read = (path: string) => readFile(new URL('../' + path, import.meta.url), 'utf8')
const manifest = JSON.parse(await read('package.json'))
const code = await read(manifest.exports['./client'])
const ns = 'dsh-dictation-refine'
type Entry = { name: string, id?: string, key?: string, locale?: string, priority?: number, inject?: () => unknown }
type Module = { id: string, factory(load: (key: string) => unknown): { apply(ctx: unknown): void } }
type Labels = Record<string, Record<string, string>>
const registrations: Module[] = []
const channels = new Map<string, Set<MockChannel>>()
class MockChannel {
  readonly name: string
  onmessage: ((event: { data: unknown }) => void) | null = null
  closed = false
  constructor(name: string) {
    this.name = name
    let group = channels.get(name)
    if (!group) channels.set(name, group = new Set())
    group.add(this)
  }
  postMessage(data: unknown) {
    if (this.closed) return
    for (const peer of channels.get(this.name) ?? []) {
      if (peer !== this && !peer.closed) peer.onmessage?.({ data })
    }
  }
  close() {
    this.closed = true
    channels.get(this.name)?.delete(this)
  }
}
const browser = {
  window: Object.assign(new EventTarget(), {
    __ModuleLoader__: { load: (item: Module) => registrations.push(item) },
  }),
  AbortController, AbortSignal, URL, Event, BroadcastChannel: MockChannel,
  document: Object.assign(new EventTarget(), { baseURI: 'http://fixture/', hidden: false }),
  fetch: async (_url: URL, _init?: RequestInit): Promise<Response> => { throw Error('Unexpected network call') },
}
runInNewContext(code, browser)

function mount(ui?: Record<string, unknown>, reactOverride?: Record<string, unknown>) {
  const plugin = registrations[0].factory(key => key === primitives ? ui
    : key === 'react' && reactOverride ? reactOverride : key === 'react-dom' ? {} : require(key))
  const effects: (() => void)[] = []
  const texts = new Map<string, Labels>()
  const entries = new Set<Entry>()
  const views = new Map<string, (props: { view: string; t: (key: string) => string }) => { type: (p: { t: (k: string) => string }) => unknown; props: { t: (k: string) => string } } | null>()
  const listeners = new Set<() => void>()
  const activity = 'conversation.input.activity'
  const occupants = new Map<Entry, unknown>()
  type Plan = (sessionId: string, signal: AbortSignal, workspaceId?: string) => ReturnType<typeof forEditor>
  let plan!: Plan
  function register(entry: Entry, component: unknown) {
    assert.equal(typeof component, 'function')
    entries.add(entry)
    if (entry.name === activity) occupants.set(entry, { component, options: entry, ...entry })
    if (entry.name === 'plugins.bundle.config' && entry.key) views.set(entry.key, component as never)
    return () => { entries.delete(entry); occupants.delete(entry); if (entry.key) views.delete(entry.key) }
  }
  const ordered = () => [...occupants.keys()].sort((a, b) => (a.priority ?? 0) - (b.priority ?? 0)).map(e => occupants.get(e))
  plugin.apply({
    on(name: string, listener: Plan) {
      assert.equal(name, 'miorin/dictation-refine/plan')
      plan = listener
    },
    effect: (install: () => () => void) => effects.push(install()),
    locale: { bind: () => (key: string) => key, register(key: string, labels: Labels) {
      assert.ok(!texts.has(key))
      texts.set(key, labels)
      return () => texts.delete(key)
    } },
    slots: {
      inject: (_slot: string, install: () => () => void) => effects.push(install()),
      register, entries: ordered, entriesOfSlot: () => ordered().slice(0, 1),
      subscribe: (_slot: string, fn: () => void) => { listeners.add(fn); return () => listeners.delete(fn) },
    },
  })
  return { texts, entries, views, register, plan, notify() { for (const fn of listeners) fn() }, dispose() {
    while (effects.length) effects.pop()!()
    assert.equal(texts.size + entries.size + listeners.size, 0)
  } }
}

test('a missing recorder leaves settings available and all eight locales release on disposal', () => {
  assert.equal(registrations.length, 1)
  assert.equal(registrations[0].id, manifest.name)
  const { texts, entries, dispose } = mount()
  assert.equal(entries.size, 1)
  assert.equal([...entries][0].key, manifest.name)
  const labels = texts.get(ns)!
  assert.equal(Object.keys(labels).length, 8)
  for (const locale of Object.values(labels)) {
    assert.deepEqual(Object.keys(locale).sort(), Object.keys(labels.en).sort())
    assert.match(locale.consent, /\{provider\}/)
    assert.match(locale.manualConsent, /\{model\}/)
    assert.doesNotMatch(Object.values(locale).join(' '), /Qwen|千问/)
  }
  dispose()
})

test('the public plan preserves workspace-only transcripts and stops on revision change or unload', async t => {
  const { plan, dispose } = mount()
  const signal = new AbortController().signal
  const requests: object[] = []
  const preferences = { ...defaults, mode: 'auto', provider: 'test', model: 'editor', terms: true }
  t.mock.method(browser, 'fetch', async (url: URL, init: RequestInit) => {
    if (url.pathname.endsWith('/plan')) return Response.json({ revision: 7, preferences })
    requests.push(JSON.parse(String(init.body)))
    return new Response(null, { status: 409 })
  })
  const editor = await plan('', signal, 'workspace')
  assert.ok(editor?.automatic)
  assert.equal(editor.termsEnabled, true)
  assert.equal(editor.stepTitle?.('llm-polish'), 'test / editor')
  const text = '  原样保留引擎的转写。\n'
  assert.deepEqual({ ...await editor.refine(text, signal, 'auto') }, { status: 'stale' })
  dispose()
  assert.deepEqual({ ...await editor.refine(text, signal, 'manual') }, { status: 'cancelled' })
  assert.deepEqual(requests, [{ text, revision: 7, trigger: 'auto', sessionId: '', workspaceId: 'workspace' }])
})

test('the voice delegate follows late native registration and yields to a competing slot owner', () => {
  const slots = mount({})
  const name = 'conversation.input.activity'
  const injected = { hooks: {}, transcribe() {}, createRecording() {} }
  const remove = slots.register({ name, locale: 'voice-input', inject: () => injected }, function VoiceInput() {})
  slots.notify()
  slots.notify()
  const delegate = () => [...slots.entries].filter(e => e.priority === -1)
  assert.equal(delegate().length, 1)
  assert.equal(delegate()[0].inject!(), injected)
  const release = slots.register({ name, priority: -2 }, function Other() {})
  slots.notify()
  assert.equal(delegate().length, 0)
  release()
  slots.notify()
  assert.equal(delegate().length, 1)
  remove()
  slots.notify()
  assert.equal(delegate().length, 0)
  slots.dispose()
})

type VNode = { type: unknown; props: Record<string, unknown> }
function findNodes(node: unknown, match: (item: VNode) => boolean, out: VNode[] = []): VNode[] {
  if (!node || typeof node !== 'object') return out
  if (Array.isArray(node)) { for (const child of node) findNodes(child, match, out); return out }
  const item = node as VNode
  if ('props' in item && item.props && typeof item.props === 'object') {
    if (match(item)) out.push(item)
    for (const value of Object.values(item.props)) findNodes(value, match, out)
  }
  return out
}

function mountSettingsPanel() {
  const slots: unknown[] = []
  const cleanups = new Map<number, (() => void) | undefined>()
  let pending: { index: number; deps?: readonly unknown[]; fn: () => void | (() => void) }[] = []
  let cursor = 0, dirty = false, mounted = false
  let renderFn: (() => unknown) | undefined
  let tree: unknown
  const same = (a?: readonly unknown[], b?: readonly unknown[]) =>
    !!a && !!b && a.length === b.length && a.every((v, i) => Object.is(v, b[i]))
  function flush() {
    while (dirty && mounted && renderFn) {
      dirty = false
      cursor = 0
      pending = []
      tree = renderFn()
      const effects = pending
      pending = []
      for (const effect of effects) {
        const prev = slots[effect.index] as { deps?: readonly unknown[] } | undefined
        if (prev && same(prev.deps, effect.deps)) continue
        cleanups.get(effect.index)?.()
        slots[effect.index] = { deps: effect.deps }
        const cleanup = effect.fn()
        cleanups.set(effect.index, typeof cleanup === 'function' ? cleanup : undefined)
      }
    }
  }
  const react = {
    ...require('react'),
    useId: () => ':r0:',
    useSyncExternalStore: (_sub: unknown, read: () => unknown) => read(),
    useRef<T>(init: T) { const i = cursor++; return (slots[i] ??= { current: init }) as { current: T } },
    useCallback<T>(fn: T, deps: readonly unknown[]) {
      const i = cursor++
      const prev = slots[i] as { fn: T; deps: readonly unknown[] } | undefined
      if (prev && same(prev.deps, deps)) return prev.fn
      slots[i] = { fn, deps }
      return fn
    },
    useState<T>(init: T | (() => T)) {
      const i = cursor++
      if (!(i in slots)) slots[i] = typeof init === 'function' ? (init as () => T)() : init
      const set = (next: T | ((prev: T) => T)) => {
        const prev = slots[i] as T
        const value = typeof next === 'function' ? (next as (p: T) => T)(prev) : next
        if (!Object.is(prev, value)) { slots[i] = value; dirty = true }
      }
      return [slots[i] as T, set] as const
    },
    useEffect(fn: () => void | (() => void), deps?: readonly unknown[]) { pending.push({ index: cursor++, deps, fn }) },
  }
  const ui = { Button: 'Button', Checkbox: 'Checkbox', IconChevronDownOutlineRegular: 'Icon',
    Input: 'Input', Menu: 'Menu', SegmentedControl: 'SegmentedControl', Switch: 'Switch' }
  const mountedPlugin = mount(ui, react)
  const page = mountedPlugin.views.get(manifest.name)!({ view: 'page', t: key => key })!
  mounted = true; dirty = true; renderFn = () => page.type(page.props); flush()
  return {
    tree: () => tree,
    flush,
    unmount() {
      if (!mounted) return
      mounted = false
      for (const cleanup of cleanups.values()) cleanup?.()
      cleanups.clear()
      mountedPlugin.dispose()
    },
  }
}

async function settle(...panels: { flush(): void }[]) {
  for (let i = 0; i < 6; i++) {
    await new Promise(resolve => setImmediate(resolve))
    for (const panel of panels) panel.flush()
  }
}

test('a running host without example support still provides manual Apple refinement and editable terms', async t => {
  const preferences = { mode: 'manual', target: 'apple', provider: '', model: '', timeoutMs: 3000, terms: true }
  const writes: unknown[] = []
  let response: object = preferences
  t.mock.method(browser, 'fetch', async (url: URL, init?: RequestInit) => {
    if (url.pathname.endsWith('/polish')) {
      const body = JSON.parse(String(init?.body))
      assert.equal(body.revision, 5)
      assert.equal(body.trigger, 'manual')
      return Response.json({ status: 'polished', text: 'Test.', termCount: 1 })
    }
    if (init?.method === 'POST') {
      const body = JSON.parse(String(init.body))
      writes.push(body)
      response = body.preferences
    }
    return Response.json({ revision: 5 + writes.length, preferences: response, macHost: true, appleAvailable: true,
      providers: [], localModels: [] })
  })
  const { plan, dispose } = mount()
  t.after(dispose)
  const signal = new AbortController().signal
  const editor = await plan('s', signal)
  assert.equal(editor?.automatic, false)
  assert.equal(editor?.termsEnabled, true)
  assert.equal((await editor!.refine('Test', signal, 'manual')).status, 'polished')
  const panel = mountSettingsPanel()
  t.after(() => panel.unmount())
  await settle(panel)
  const control = (label: string) => findNodes(panel.tree(), n => n.type === 'Switch' && n.props.label === label)[0]
  assert.equal(control('examples'), undefined)
  assert.equal(control('terms').props.checked, true)
  ;(control('terms').props.onChange as (value: boolean) => void)(false)
  await settle(panel)
  assert.deepEqual(writes, [{ revision: 5, preferences: { ...preferences, terms: false } }])
  assert.equal(control('terms').props.checked, false)
  for (const patch of [{ useExamples: null }, { terms: undefined }, { unknown: true }, { mode: 'raw', terms: false }]) {
    response = { ...preferences, ...patch }
    assert.equal(await plan('s', signal), undefined)
  }
})

test('examples are opt-in, disclosed on confirmation and cleared when the model is disabled', async t => {
  const initial: Preferences = { ...defaults, mode: 'manual', provider: 'test', model: 'm1', terms: true }
  const writes: { preferences: Preferences; consent?: string; examplesConsent?: boolean; termsConsent?: boolean }[] = []
  t.mock.method(browser, 'fetch', async (url: URL, init?: RequestInit) => {
    if (url.pathname.endsWith('/models')) return Response.json({ models: [{ id: 'm1', name: 'M1' }] })
    if (init?.method === 'POST') writes.push(JSON.parse(String(init.body)))
    return Response.json({
      revision: writes.length, preferences: writes.at(-1)?.preferences ?? initial, macHost: false, appleAvailable: false,
      providers: [{ id: 'test', name: 'Test' }], localModels: [],
    })
  })
  const panel = mountSettingsPanel()
  t.after(() => panel.unmount())
  await settle(panel)
  const control = (label: string) => findNodes(panel.tree(), n => n.type === 'Switch' && n.props.label === label)[0]
  const confirmation = () => findNodes(panel.tree(), n => n.type === 'Checkbox')[0]
  const pipeline = () => findNodes(panel.tree(), n => !!n.props.spec)[0]
  const change = async (node: VNode, value: unknown) => {
    ;(node.props.onChange as (value: unknown) => void)(value)
    await settle(panel)
  }
  assert.equal(control('examples').props.checked, false)
  assert.equal(control('examples').props.describedBy, ':r0:-examples')
  await change(control('examples'), true)
  assert.equal(writes.length, 0)
  assert.equal(confirmation().props.label, 'manualConsent beforeModel termsHint examplesHint')
  const cancel = findNodes(panel.tree(), n => n.type === 'Button' && n.props.children === 'cancel')[0]
  ;(cancel.props.onClick as () => void)()
  await settle(panel)
  assert.equal(control('examples').props.checked, false)
  assert.equal(control('terms').props.checked, true)
  assert.equal(writes.length, 0)

  const row = findNodes(panel.tree(), n => n.props.description === 'examplesHint')[0]
  ;(row.props.onTitleClick as () => void)()
  await settle(panel)
  await change(control('terms'), false)
  assert.equal(confirmation().props.label, 'manualConsent beforeModel examplesHint')
  await change(confirmation(), true)
  assert.deepEqual(writes, [{ revision: 0, preferences: { ...initial, useExamples: true, terms: false },
    consent: 'transcript', examplesConsent: true, termsConsent: false }])
  const mode = findNodes(panel.tree(), n => n.type === 'SegmentedControl' && n.props.id === ':r0:')[0]
  await change(mode, 'auto')
  assert.equal(confirmation().props.label, 'consent beforeModel examplesHint')
  await change(confirmation(), true)
  assert.equal(writes[1].examplesConsent, true)
  const [acronyms, model] = DEFAULT_PIPELINE.nodes
  await change(pipeline(), { version: 1, nodes: [acronyms, { ...model, enabled: false }] })
  assert.equal(control('examples'), undefined)
  assert.equal(writes[2].preferences.useExamples, false)
  assert.equal(writes[2].consent, undefined)
  await change(pipeline(), DEFAULT_PIPELINE)
  assert.equal(control('examples').props.checked, false)
  assert.equal(confirmation().props.label, 'consent beforeModel')
  assert.equal(writes.length, 3)
})

test('settings auto-refreshes local models on focus/visibility/broadcast only when clean and cleans up on unmount', async t => {
  const basePrefs = { ...defaults, mode: 'manual' as const, target: 'provider' as const, provider: 'test', model: 'm1' }
  let server = {
    revision: 1, preferences: basePrefs, macHost: false, appleAvailable: false,
    providers: [{ id: 'test', name: 'Test' }], localModels: [] as { id: string; name: string }[],
  }
  let settingsGets = 0
  let failNextGet = false
  let holdGet: { signal?: AbortSignal; resolve: (res: Response) => void } | undefined
  let holdNextGet = false
  browser.document.hidden = false
  t.mock.method(browser, 'fetch', async (url: URL, init?: RequestInit) => {
    if (url.pathname.endsWith('/models')) return Response.json({ models: [{ id: 'm1', name: 'M1' }] })
    if (init?.method === 'POST') {
      const body = JSON.parse(String(init.body))
      server = { ...server, revision: server.revision + 1, preferences: body.preferences }
      return Response.json(server)
    }
    settingsGets++
    if (failNextGet) { failNextGet = false; return new Response(null, { status: 503 }) }
    if (holdNextGet) {
      holdNextGet = false
      return await new Promise<Response>(resolve => { holdGet = { signal: init?.signal ?? undefined, resolve } })
    }
    return Response.json(server)
  })

  const panelA = mountSettingsPanel()
  t.after(() => panelA.unmount())
  await settle(panelA)
  assert.equal(settingsGets, 1)
  const targetControl = (panel: { tree(): unknown }) =>
    findNodes(panel.tree(), n => n.type === 'SegmentedControl' && n.props.id === ':r0:-target')[0]
  const modeControl = (panel: { tree(): unknown }) =>
    findNodes(panel.tree(), n => n.type === 'SegmentedControl' && n.props.id === ':r0:')[0]
  assert.equal(targetControl(panelA), undefined)

  // Focus refresh runs silently (without flashing loading) and deduplicates back-to-back visibility/focus events.
  server = { ...server, localModels: [{ id: 'qwen2.5-0.5b', name: 'Qwen2.5 0.5B' }] }
  holdNextGet = true
  browser.window.dispatchEvent(new Event('focus'))
  await settle(panelA)
  assert.equal(settingsGets, 2)
  assert.ok(modeControl(panelA), 'panel stays mounted during background refresh')
  browser.document.dispatchEvent(new Event('visibilitychange'))
  browser.window.dispatchEvent(new Event('focus'))
  assert.equal(settingsGets, 2, 'deduplicates concurrent focus and visibility refreshes')
  holdGet!.resolve(Response.json(server))
  holdGet = undefined
  await settle(panelA)
  const options = targetControl(panelA)?.props.options as { value: string }[]
  assert.deepEqual(Array.from(options, o => o.value), ['local', 'provider'])

  // Hidden tab does not refresh; transient background refresh failure keeps loaded settings intact.
  browser.document.hidden = true
  browser.document.dispatchEvent(new Event('visibilitychange'))
  assert.equal(settingsGets, 2)
  browser.document.hidden = false
  failNextGet = true
  browser.document.dispatchEvent(new Event('visibilitychange'))
  await settle(panelA)
  assert.equal(settingsGets, 3)
  assert.equal(modeControl(panelA)?.props.value, 'manual')
  assert.equal(findNodes(panelA.tree(), n => n.props.feedback && (n.props.feedback as { text?: string }).text === 'conflict').length, 0)

  // Dirty preference edits block focus and BroadcastChannel refreshes until cancelled.
  ;(targetControl(panelA).props.onChange as (target: string) => void)('local')
  await settle(panelA)
  assert.equal(targetControl(panelA).props.value, 'local')
  browser.window.dispatchEvent(new Event('focus'))
  const external = new MockChannel(ns)
  external.postMessage('reload')
  await settle(panelA)
  assert.equal(settingsGets, 3, 'dirty changes suppress auto-refresh')
  assert.equal(targetControl(panelA).props.value, 'local')
  const cancelBtn = findNodes(panelA.tree(), n => n.type === 'Button' && n.props.children === 'cancel')[0]
  ;(cancelBtn.props.onClick as () => void)()
  await settle(panelA)
  assert.equal(targetControl(panelA).props.value, 'provider')

  // Editing Timeout blocks auto-refresh until blurred.
  const timeoutNode = findNodes(panelA.tree(), n => typeof n.props.onDirty === 'function')[0]
  ;(timeoutNode.props.onDirty as (dirty: boolean) => void)(true)
  browser.window.dispatchEvent(new Event('focus'))
  external.postMessage('reload')
  await settle(panelA)
  assert.equal(settingsGets, 3, 'dirty timeout input suppresses auto-refresh')
  ;(timeoutNode.props.onDirty as (dirty: boolean) => void)(false)

  // Starting an edit aborts an in-flight background refresh so stale data cannot overwrite the edit.
  holdNextGet = true
  browser.window.dispatchEvent(new Event('focus'))
  await settle(panelA)
  assert.equal(settingsGets, 4)
  const inflight = holdGet!
  holdGet = undefined
  ;(targetControl(panelA).props.onChange as (target: string) => void)('local')
  assert.equal(inflight.signal?.aborted, true, 'edit aborts in-flight background refresh')
  inflight.resolve(Response.json({ ...server, localModels: [] }))
  await settle(panelA)
  assert.equal(targetControl(panelA).props.value, 'local')
  ;(findNodes(panelA.tree(), n => n.type === 'Button' && n.props.children === 'cancel')[0].props.onClick as () => void)()
  await settle(panelA)

  // Cross-tab BroadcastChannel syncs a clean sibling panel without self-echoing, superseding older reads.
  const panelB = mountSettingsPanel()
  t.after(() => panelB.unmount())
  await settle(panelB)
  assert.equal(settingsGets, 5)
  assert.equal(modeControl(panelB).props.value, 'manual')
  holdNextGet = true
  browser.window.dispatchEvent(new Event('focus'))
  await settle(panelA, panelB)
  const getsBeforeSave = settingsGets
  const staleB = holdGet!
  holdGet = undefined
  ;(modeControl(panelA).props.onChange as (mode: string) => void)('raw')
  await settle(panelA, panelB)
  assert.equal(staleB.signal?.aborted, true, 'broadcast supersedes an older in-flight read')
  staleB.resolve(Response.json({ ...server, preferences: basePrefs }))
  await settle(panelA, panelB)
  assert.equal(settingsGets, getsBeforeSave + 1, 'only sibling panel reloads on save broadcast')
  assert.equal(modeControl(panelA).props.value, 'raw')
  assert.equal(modeControl(panelB).props.value, 'raw')

  // Unmounting removes all listeners and closes channels.
  panelA.unmount()
  panelB.unmount()
  const afterUnmount = settingsGets
  browser.window.dispatchEvent(new Event('focus'))
  browser.document.dispatchEvent(new Event('visibilitychange'))
  external.postMessage('reload')
  external.close()
  await settle()
  assert.equal(settingsGets, afterUnmount)
  assert.equal(channels.get(ns)?.size ?? 0, 0)
})

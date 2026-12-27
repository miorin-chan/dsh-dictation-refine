import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { after, test } from 'node:test'
import { runInNewContext } from 'node:vm'
import { defaults, LOCAL_INSTRUCT_BUNDLE, type Settings } from '../lib/preferences.js'
import { createSettingsStore } from '../lib/settings-store.js'

const primitives = '@deepseek-ai/dsh-client-ui-primitives'
const require = createRequire(import.meta.url)
const read = (path: string) => readFile(new URL('../' + path, import.meta.url), 'utf8')
const manifest = JSON.parse(await read('package.json'))
const code = await read(manifest.exports['./client'])

const prevWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
const prevDocument = Object.getOwnPropertyDescriptor(globalThis, 'document')
Object.defineProperty(globalThis, 'window', {
  value: new EventTarget(),
  configurable: true,
  writable: true,
})
Object.defineProperty(globalThis, 'document', {
  value: Object.assign(new EventTarget(), { baseURI: 'http://fixture/', hidden: false }),
  configurable: true,
  writable: true,
})
after(() => {
  if (prevWindow !== undefined) Object.defineProperty(globalThis, 'window', prevWindow)
  else Reflect.deleteProperty(globalThis, 'window')
  if (prevDocument !== undefined) Object.defineProperty(globalThis, 'document', prevDocument)
  else Reflect.deleteProperty(globalThis, 'document')
})

type Entry = { name: string; key?: string }
type Module = { id: string; factory(load: (key: string) => unknown): { apply(ctx: unknown): void } }
type VNode = { type: unknown; props: Record<string, unknown> }

const isVNode = (value: unknown): value is VNode =>
  Boolean(value && typeof value === 'object' && 'type' in value && 'props' in value
    && value.props && typeof value.props === 'object')

function renderTree(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(renderTree)
  if (!isVNode(value)) return value
  if (typeof value.type === 'function') {
    return renderTree((value.type as (p: Record<string, unknown>) => unknown)(value.props))
  }
  return {
    type: value.type,
    props: Object.fromEntries(Object.entries(value.props).map(([key, val]) => [
      key,
      isVNode(val) || Array.isArray(val) ? renderTree(val) : val,
    ])),
  }
}

function collect(node: unknown, match: (n: VNode) => boolean, out: VNode[] = []): VNode[] {
  if (Array.isArray(node)) {
    for (const child of node) collect(child, match, out)
    return out
  }
  if (!isVNode(node)) return out
  if (match(node)) out.push(node)
  for (const val of Object.values(node.props)) collect(val, match, out)
  return out
}

function textOf(node: unknown): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join(' ')
  if (!isVNode(node)) return ''
  return Object.values(node.props).filter(val => typeof val !== 'function').map(textOf).join(' ')
}

test('settings panel always shows the local target tab and guides users to Local Instruct Models when empty', async t => {
  const fakeReact = {
    Fragment: Symbol('Fragment'),
    createContext: (value: unknown) => ({ Provider: Symbol('Provider'), Consumer: Symbol('Consumer'), value }),
    forwardRef: (fn: unknown) => fn,
    createElement: (type: unknown, props: Record<string, unknown> | null, ...children: unknown[]) => ({
      type,
      props: props ?? {},
      children,
    }),
    useCallback: <T,>(fn: T) => fn,
    useContext: <T,>(ctx: { value: T }) => ctx.value,
    useEffect() {},
    useId: () => 'dr-test',
    useLayoutEffect() {},
    useMemo: <T,>(fn: () => T) => fn(),
    useRef: <T,>(value: T) => ({ current: value }),
    useState: <T,>(init: T | (() => T)) => [typeof init === 'function' ? (init as () => T)() : init, () => {}],
    useSyncExternalStore: <T,>(_sub: unknown, read: () => T) => read(),
  }
  const Button = Symbol('Button')
  const SegmentedControl = Symbol('SegmentedControl')
  const IconRightUpOutlineRegular = Symbol('IconRightUpOutlineRegular')
  const stubUI = {
    Button,
    SegmentedControl,
    IconRightUpOutlineRegular,
    IconChevronDownOutlineRegular: Symbol('IconChevronDownOutlineRegular'),
    IconEllipsisOutlineRegular: Symbol('IconEllipsisOutlineRegular'),
    IconInfoOutlineRegular: Symbol('IconInfoOutlineRegular'),
    IconPlusOutlineRegular: Symbol('IconPlusOutlineRegular'),
    Input: Symbol('Input'),
    Menu: Symbol('Menu'),
    Modal: Symbol('Modal'),
    Switch: Symbol('Switch'),
    Tooltip: Symbol('Tooltip'),
  }
  const registrations: Module[] = []
  runInNewContext(code, {
    window: Object.assign(new EventTarget(), {
      __ModuleLoader__: { load: (item: Module) => registrations.push(item) },
    }),
    AbortController,
    AbortSignal,
    URL,
    document: Object.assign(new EventTarget(), { baseURI: 'http://fixture/', hidden: false }),
    fetch: async (): Promise<Response> => { throw new Error('Unexpected network call') },
  })
  assert.equal(registrations.length, 1)
  const fakeJsxRuntime = {
    Fragment: fakeReact.Fragment,
    jsx: (type: unknown, props: Record<string, unknown>) => ({ type, props: props ?? {} }),
    jsxs: (type: unknown, props: Record<string, unknown>) => ({ type, props: props ?? {} }),
  }
  const plugin = registrations[0].factory(key =>
    key === primitives ? stubUI
      : key === 'react' ? fakeReact
        : key === 'react/jsx-runtime' ? fakeJsxRuntime
          : key === 'react-dom' ? {}
            : require(key))

  const effects: (() => void)[] = []
  const listeners = new Set<() => void>()
  const injectCallbacks = new Map<string, { cb: (scope: Record<string, unknown>) => void; cleanups: (() => void)[] }>()
  let settingsView!: (props: Record<string, unknown>) => VNode | null
  plugin.apply({
    on() {},
    inject(deps: string[], cb: (scope: Record<string, unknown>) => void) {
      injectCallbacks.set(deps.join(','), { cb, cleanups: [] })
    },
    effect: (install: () => () => void) => effects.push(install()),
    locale: { bind: () => (key: string) => key, register: () => () => {} },
    slots: {
      inject: (_slot: string, install: () => () => void) => effects.push(install()),
      register(entry: Entry, comp: unknown) {
        if (entry.name === 'plugins.bundle.config' && entry.key === manifest.name) {
          settingsView = comp as typeof settingsView
        }
        return () => {}
      },
      entries: () => [],
      entriesOfSlot: () => [],
      subscribe: (_slot: string, fn: () => void) => {
        listeners.add(fn)
        return () => listeners.delete(fn)
      },
    },
  })

  const navCalls: string[] = []
  const navEntry = injectCallbacks.get('pluginNavigation')
  assert.ok(navEntry, 'registers optional pluginNavigation inject')
  navEntry.cb({
    pluginNavigation: { openBundle: (pkg: string) => { navCalls.push(`bundle:${pkg}`) } },
    effect: (install: () => () => void) => navEntry.cleanups.push(install()),
  })

  const settle = () => new Promise(resolve => setImmediate(resolve))
  const savedSettings = async (settings: Settings) => {
    t.mock.method(globalThis, 'fetch', async () => Response.json(settings))
    const store = createSettingsStore()
    const close = store.open()
    t.after(close)
    await settle()
    return store
  }

  const basePrefs = { ...defaults, mode: 'manual' as const, provider: 'test', model: 'm1' }
  const tFn = (key: string) => key

  // 1. Non-Mac with empty localModels still shows ['local', 'provider'] in runsOn.
  const nonMacStore = await savedSettings({
    revision: 1,
    preferences: basePrefs,
    macHost: false,
    appleAvailable: false,
    providers: [{ id: 'test', name: 'Test' }],
    localPluginActive: false,
    localModels: [],
  })
  const nonMacTree = renderTree(settingsView({ view: 'page', t: tFn, store: nonMacStore }))
  const nonMacTarget = collect(nonMacTree, n => n.type === SegmentedControl && n.props.label === 'runsOn')[0]
  assert.ok(nonMacTarget)
  assert.deepEqual(Array.from(nonMacTarget.props.options as { value: string }[], opt => opt.value), ['local', 'provider'])

  // 2. Mac with empty localModels shows ['apple', 'local', 'provider'], and local guides plugin setup.
  const macStore = await savedSettings({
    revision: 1,
    preferences: basePrefs,
    macHost: true,
    appleAvailable: false,
    appleReason: 'notEnabled',
    providers: [{ id: 'test', name: 'Test' }],
    localPluginActive: false,
    localModels: [],
  })
  const macInitial = renderTree(settingsView({ view: 'page', t: tFn, store: macStore }))
  const macTarget = collect(macInitial, n => n.type === SegmentedControl && n.props.label === 'runsOn')[0]
  assert.ok(macTarget)
  assert.deepEqual(Array.from(macTarget.props.options as { value: string }[], opt => opt.value), ['apple', 'local', 'provider'])

  macStore.edit({ target: 'local', provider: '', model: '' })
  const needsPluginTree = renderTree(settingsView({ view: 'page', t: tFn, store: macStore }))
  const needsPluginText = textOf(needsPluginTree)
  assert.match(needsPluginText, /localPending/)
  assert.match(needsPluginText, /localNeedsPlugin/)
  assert.doesNotMatch(needsPluginText, /missingModel/)
  const openBtn = collect(needsPluginTree, n => n.type === Button && textOf(n).includes('openLocalPlugin'))[0]
  assert.ok(openBtn)
  ;(openBtn.props.onClick as () => void)()
  assert.deepEqual(navCalls, [`bundle:${LOCAL_INSTRUCT_BUNDLE}`])

  // 3. With localPluginActive: true and no downloaded models, shows download guidance and uses Universe when present.
  const universeCalls: string[] = []
  const uniEntry = injectCallbacks.get('atlasUniverse')
  assert.ok(uniEntry, 'registers optional atlasUniverse inject')
  uniEntry.cb({
    atlasUniverse: {
      getSnapshot: () => ({ members: [{ name: LOCAL_INSTRUCT_BUNDLE }] }),
      unfold: (pkg: string) => {
        universeCalls.push(`unfold:${pkg}`)
        return true
      },
    },
    effect: (install: () => () => void) => uniEntry.cleanups.push(install()),
  })
  const activeEmptyStore = await savedSettings({
    revision: 1,
    preferences: basePrefs,
    macHost: false,
    appleAvailable: false,
    providers: [{ id: 'test', name: 'Test' }],
    localPluginActive: true,
    localModels: [],
  })
  activeEmptyStore.edit({ target: 'local', provider: '', model: '' })
  const needsDownloadTree = renderTree(settingsView({ view: 'page', t: tFn, store: activeEmptyStore }))
  const needsDownloadText = textOf(needsDownloadTree)
  assert.match(needsDownloadText, /localNeedsDownload/)
  assert.doesNotMatch(needsDownloadText, /localNeedsPlugin/)
  const uniBtn = collect(needsDownloadTree, n => n.type === Button && textOf(n).includes('openLocalPlugin'))[0]
  assert.ok(uniBtn)
  ;(uniBtn.props.onClick as () => void)()
  assert.deepEqual(universeCalls, [`unfold:${LOCAL_INSTRUCT_BUNDLE}`])

  // The model plugin supplies the dialog even when Universe is present. A ready model never replaces management.
  const manager = injectCallbacks.get('localInstructModels')
  assert.ok(manager)
  manager.cb({
    localInstructModels: { Dialog: () => null },
    effect: (install: () => () => void) => manager.cleanups.push(install()),
  })
  const localRow = (store: ReturnType<typeof createSettingsStore>) => {
    const page = renderTree(settingsView({ view: 'page', t: tFn, store }))
    const [row] = collect(page, n => n.props['aria-label'] === 'localModel' && n.props.role === 'group')
    assert.ok(row)
    const [manage] = collect(row, n => n.type === Button && n.props['aria-haspopup'] === 'dialog')
    assert.ok(manage)
    assert.match(textOf(manage), /manageModels/)
    assert.doesNotMatch(textOf(page), /openLocalPlugin/)
    return { page, row }
  }
  const empty = localRow(activeEmptyStore)
  assert.equal(collect(empty.row, n => n.type === Button && n.props.onClick === activeEmptyStore.discard).length, 1)
  const [pendingItem] = collect(empty.page, n => n.props.className === 'knobs-item' && textOf(n).includes('localPending'))
  assert.ok(pendingItem)
  assert.match(textOf(pendingItem), /localModel/)
  const readyStore = await savedSettings({
    revision: 1, preferences: { ...defaults, mode: 'manual', target: 'local', model: 'first' },
    macHost: false, appleAvailable: false, providers: [], localPluginActive: true,
    localModels: [{ id: 'first', name: 'First' }],
  })
  const ready = localRow(readyStore)
  assert.match(textOf(ready.row), /First/)
  assert.doesNotMatch(textOf(ready.page), /localPending/)
  assert.equal(collect(ready.row, n => n.type === Button && n.props.onClick === readyStore.discard).length, 0)
  for (const cleanup of manager.cleanups) cleanup()
  assert.match(textOf(renderTree(settingsView({ view: 'page', t: tFn, store: readyStore }))), /openLocalPlugin/)

  // All injected scope cleanups and plugin effects tear down cleanly without leaked listeners.
  for (const cleanup of uniEntry.cleanups) cleanup()
  for (const cleanup of navEntry.cleanups) cleanup()
  while (effects.length) effects.pop()!()
  assert.equal(listeners.size, 0)
})

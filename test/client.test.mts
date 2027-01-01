import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { after, test } from 'node:test'
import {
  assertEightLocaleParity,
  createTestContext,
  installDomEnvironment,
  loadClientBundle,
  type ReactLike,
} from '@miorin/dsh-plugin-test-kit'
import { defaults } from '../lib/preferences.js'
import { DEFAULT_MODEL_CONFIG, DEFAULT_PIPELINE } from '../lib/pipeline.js'
import { models } from '../lib/local-catalog.js'
import type { forEditor, Transcribe } from '../lib/passage.js'

const primitives = '@deepseek-ai/dsh-client-ui-primitives'
const read = (path: string) => readFile(new URL('../' + path, import.meta.url), 'utf8')
const manifest = JSON.parse(await read('package.json'))
const clientUrl = new URL('../' + manifest.exports['./client'], import.meta.url)
const ns = 'dsh-dictation-refine'

const prevDocument = Object.getOwnPropertyDescriptor(globalThis, 'document')
Object.defineProperty(globalThis, 'document', {
  value: Object.assign(new EventTarget(), { baseURI: 'http://fixture/', hidden: false }),
  configurable: true,
  writable: true,
})
after(() => {
  if (prevDocument !== undefined) Object.defineProperty(globalThis, 'document', prevDocument)
  else Reflect.deleteProperty(globalThis, 'document')
})

function loadBundle(options?: { ui?: Record<string, unknown>; react?: ReactLike }) {
  return loadClientBundle(clientUrl, {
    expectedId: manifest.name,
    react: options?.react,
    modules: {
      [primitives]: options?.ui,
      'react-dom': {},
    },
  })
}

// Real DSH SlotRegistry entries expose option fields alongside `.options`; preserve identity for WeakSet checks.
function withFlatSlotEntries(ctx: ReturnType<typeof createTestContext>) {
  const cache = new WeakMap<object, Record<string, unknown>>()
  const flatten = (entry: { options: Record<string, unknown>; component: unknown }) => {
    let wrapped = cache.get(entry)
    if (!wrapped) {
      wrapped = { ...entry.options, options: entry.options, component: entry.component }
      cache.set(entry, wrapped)
    }
    return wrapped
  }
  const origEntries = ctx.slots.entries.bind(ctx.slots)
  const origEntriesOfSlot = ctx.slots.entriesOfSlot.bind(ctx.slots)
  ctx.slots.entries = (slotName => origEntries(slotName).map(flatten)) as typeof ctx.slots.entries
  ctx.slots.entriesOfSlot = (slotName => origEntriesOfSlot(slotName).map(flatten)) as typeof ctx.slots.entriesOfSlot
  return ctx
}

function mount(ui?: Record<string, unknown>) {
  const bundle = loadBundle({ ui })
  const ctx = withFlatSlotEntries(createTestContext())
  type Plan = (sessionId: string, signal: AbortSignal, workspaceId?: string) => ReturnType<typeof forEditor>
  type PostProcess = (signal: AbortSignal) => Promise<{ smartOmitPeriod?: boolean; sentenceSeparator?: 'inline' | 'newline' } | undefined>
  let plan!: Plan
  let postProcess!: PostProcess
  const rawOn = ctx.on
  ctx.on = (event: string, listener: (...args: any[]) => void) => {
    if (event === 'miorin/dictation-refine/plan') plan = listener as Plan
    else if (event === 'miorin/dictation-refine/post-process') postProcess = listener as PostProcess
    else assert.fail(`Unexpected event ${event}`)
    return rawOn(event, listener)
  }
  bundle.plugin.apply(ctx)
  return {
    bundle,
    ctx,
    plan,
    postProcess,
    dispose() {
      ctx.disposeSync()
      ctx.assertClean()
    },
  }
}

test('a missing recorder leaves settings available and all eight locales release on disposal', () => {
  const { bundle, ctx, dispose } = mount()
  assert.equal(bundle.id, manifest.name)
  assert.deepEqual(bundle.plugin.inject, ['locale', 'slots'])
  assert.equal(ctx.slots.size, 1)
  assert.equal(ctx.slots.require('plugins.bundle.config').options.key, manifest.name)
  const labels = ctx.locale.getNamespace(ns)!
  assertEightLocaleParity(labels)
  for (const locale of Object.values(labels)) {
    assert.match(locale.consent, /\{provider\}/)
    assert.match(locale.manualConsent, /\{model\}/)
    assert.match(locale.localQuestion, /\{name\}/)
    assert.match(locale.localQuestion, /\{size\}/)
    const guidance = models.map(model => locale[model.profile])
    assert.ok(guidance.every(text => text?.trim()))
    assert.equal(new Set(guidance).size, models.length)
    assert.ok(locale.nonCommercial?.trim())
    assert.doesNotMatch(Object.values(locale).join(' '), /Qwen|千问|Local Instruct Models|本地指令模型/)
  }
  assert.match(labels.zh.nonCommercial, /仅限非商用/)
  assert.match(labels.en.nonCommercial, /non-commercial/i)
  dispose()
})

test('the public plan preserves workspace-only transcripts and stops on revision change or unload', async t => {
  const { plan, postProcess, dispose } = mount()
  const signal = new AbortController().signal
  const requests: object[] = []
  const [acronyms, numerals, model] = DEFAULT_PIPELINE.nodes
  const config = { ...DEFAULT_MODEL_CONFIG, provider: 'test', model: 'editor', terms: true }
  const preferences = {
    ...defaults, mode: 'auto', smartOmitPeriod: true, sentenceSeparator: 'newline',
    pipeline: { version: 1, nodes: [acronyms, numerals, { ...model, config }] },
  }
  t.mock.method(globalThis, 'fetch', async (url: string | URL, init?: RequestInit) => {
    if (new URL(String(url)).pathname.endsWith('/plan')) return Response.json({ revision: 7, preferences })
    requests.push(JSON.parse(String(init?.body)))
    return new Response(null, { status: 409 })
  })
  assert.deepEqual({ ...await postProcess(signal) }, { smartOmitPeriod: true, sentenceSeparator: 'newline' })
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

test('post-process event still exposes settings when refinement mode is raw', async t => {
  const { plan, postProcess, dispose } = mount()
  const signal = new AbortController().signal
  t.mock.method(globalThis, 'fetch', async () => Response.json({
    revision: 1,
    preferences: { ...defaults, mode: 'raw', smartOmitPeriod: true, sentenceSeparator: 'newline' },
  }))
  assert.equal(await plan('', signal), undefined)
  assert.deepEqual({ ...await postProcess(signal) }, { smartOmitPeriod: true, sentenceSeparator: 'newline' })
  dispose()
})

test('the voice delegate follows late native registration and yields to a competing slot owner', () => {
  const { ctx, dispose } = mount({})
  const name = 'conversation.input.activity'
  const injected = { hooks: {}, transcribe() {}, createRecording() {} }
  const remove = ctx.slots.register({ name, locale: 'voice-input', inject: () => injected }, function VoiceInput() {})
  const delegate = () => ctx.slots.entries(name).filter(e => e.options.priority === -1)
  assert.equal(delegate().length, 1)
  assert.equal(delegate()[0].options.inject!(), injected)
  const release = ctx.slots.register({ name, priority: -2 }, function Other() {})
  assert.equal(delegate().length, 0)
  release()
  assert.equal(delegate().length, 1)
  remove()
  assert.equal(delegate().length, 0)
  dispose()
})

test('the native recorder shows a localized toast for unavailable settings and removes it on completion', async t => {
  const dom = installDomEnvironment({ fromUrl: import.meta.url, url: 'http://fixture/' })
  let dismiss!: () => void
  const { bundle, ctx, dispose } = mount({
    Toast({ text, onDone }: { text: string; onDone(): void }) {
      dismiss = onDone
      return text
    },
  })
  const roots = bundle.createRootManager()
  t.after(() => {
    roots.unmountAll()
    dispose()
    dom.restore()
  })
  ctx.locale.setLocale('zh')
  t.mock.method(globalThis, 'fetch', async () => Response.json({}))
  const name = 'conversation.input.activity'
  const injected = { hooks: {}, createRecording() {}, transcribe: async () => ({ ok: true, value: { text: '原话' } }) }
  let transcribe!: Transcribe
  ctx.slots.register({ name, locale: 'voice-input', inject: () => injected }, (props: { transcribe: Transcribe }) => {
    transcribe = props.transcribe
    return null
  })
  const entry = ctx.slots.entries(name).find(e => e.options.priority === -1)!
  const { container } = roots.mountSlot(entry, { ownerProps: {
    sessionId: 's', useInput: () => undefined, inputActions: { captureInsertion: () => ({ start: 0, end: 0, draftRev: 0 }) },
  } })
  await bundle.react.act!(async () => { await transcribe({}, new AbortController().signal) })
  assert.equal(container.textContent, '无法读取设置，本段未润色。')
  roots.act(dismiss)
  assert.equal(container.textContent, '')
})

test('the voice delegate prewarms only standby host-local providers when native recording starts', async () => {
  let captured: ((active: boolean) => void) | undefined
  let currentCatalog: {
    selection: { providerId: string }
    providers: Array<{ id: string; location: string; preparation: { phase: string } }>
  } | null = null
  const prepared: string[] = []
  let shouldReject = false

  const name = 'conversation.input.activity'
  const injected = {
    hooks: { speechReadiness: { getSnapshot: () => ({ catalog: currentCatalog }) } },
    transcribe() {},
    createRecording() {},
    prepare(providerId: string) {
      prepared.push(providerId)
      return shouldReject ? Promise.reject(new Error('wake failed')) : Promise.resolve()
    },
  }
  const inputActions = { captureInsertion: () => ({ start: 0, end: 0, draftRev: 0 }) }
  function Native(props: { onActiveChange: (active: boolean) => void }) {
    captured = props.onActiveChange
    return null
  }
  // Stateless VDOM stand-in: only inspects the delegate's returned element tree.
  const fakeReact: ReactLike & Record<string, unknown> = {
    Fragment: Symbol('Fragment'),
    createContext: (value: unknown) => ({ Provider: Symbol('Provider'), Consumer: Symbol('Consumer'), value }),
    forwardRef: (fn: unknown) => fn,
    createElement: (type: unknown, props: unknown, ...children: unknown[]) => ({ type, props, children }),
    useCallback: <T,>(fn: T) => fn,
    useEffect() {},
    useLayoutEffect() {},
    useMemo: <T,>(fn: () => T) => fn(),
    useRef: <T,>(value: T) => ({ current: value }),
    useState: <T,>(init: T) => [init, () => {}],
    useSyncExternalStore: <T,>(_sub: unknown, read: () => T) => read(),
  }
  const customBundle = loadBundle({ ui: {}, react: fakeReact })
  const customCtx = withFlatSlotEntries(createTestContext())
  customBundle.plugin.apply(customCtx)
  const remove = customCtx.slots.register({ name, locale: 'voice-input', inject: () => injected }, Native)
  const delegateEntry = customCtx.slots.entries(name).find(e => e.options.priority === -1)
  assert.ok(delegateEntry)
  const delegateComponent = delegateEntry.component as (props: unknown) => {
    type: (p: unknown) => { props: { children: unknown[] } }
    props: unknown
  }
  const wrapper = delegateComponent({
    sessionId: 's-1',
    inputActions,
    transcribe() {},
    onActiveChange() {},
    useInput: () => undefined,
    locked: false,
  })
  const tree = wrapper.type(wrapper.props) as { props: { children: Array<{ props?: { children?: { type?: typeof Native; props?: { onActiveChange: (active: boolean) => void } } } } | null> } }
  for (const child of tree.props.children) {
    if (child && typeof child === 'object' && child.props?.children?.type === Native) {
      captured = child.props.children.props?.onActiveChange
    }
  }
  assert.ok(captured, 'delegate passes onActiveChange to the native recorder')

  // Standby host-local provider triggers prewarm once on start and swallows async rejections.
  currentCatalog = {
    selection: { providerId: 'qwen-local' },
    providers: [{ id: 'qwen-local', location: 'host-local', preparation: { phase: 'standby' } }],
  }
  shouldReject = true
  captured!(true)
  await Promise.resolve()
  assert.deepEqual(prepared, ['qwen-local'])

  // Stopping recording never triggers prewarm.
  captured!(false)
  assert.deepEqual(prepared, ['qwen-local'])

  // Ready, waking, or cloud providers do not trigger prewarm.
  shouldReject = false
  for (const provider of [
    { id: 'qwen-local', location: 'host-local', preparation: { phase: 'ready' } },
    { id: 'qwen-local', location: 'host-local', preparation: { phase: 'waking' } },
    { id: 'cloud-asr', location: 'cloud', preparation: { phase: 'standby' } },
  ]) {
    currentCatalog = { selection: { providerId: provider.id }, providers: [provider] }
    captured!(true)
  }
  assert.deepEqual(prepared, ['qwen-local'])

  remove()
  customCtx.disposeSync()
  customCtx.assertClean()
})

test('provides miorinNativeRefinement when UI exists and mounts standalone slot only while miorinDraftGlossary is active', () => {
  const { ctx, dispose } = mount({})
  assert.equal(ctx.get('miorinNativeRefinement'), true)
  const name = 'conversation.input.activity'
  assert.equal(ctx.slots.entries(name).length, 0, 'stays quiet without voice-input or glossary')

  ctx.setService('miorinDraftGlossary', { subscribe: () => () => {}, match: () => undefined })
  assert.equal(ctx.slots.entries(name).filter(e => e.options.priority === 10).length, 1, 'mounts standalone fallback for glossary')

  const injected = { hooks: {}, transcribe() {}, createRecording() {} }
  const removeNative = ctx.slots.register({ name, locale: 'voice-input', inject: () => injected }, function VoiceInput() {})
  assert.equal(ctx.slots.entries(name).filter(e => e.options.priority === -1).length, 1, 'wraps voice-input when present')
  assert.equal(ctx.slots.entries(name).filter(e => e.options.priority === 10).length, 0)

  removeNative()
  assert.equal(ctx.slots.entries(name).filter(e => e.options.priority === 10).length, 1, 'returns to standalone fallback')

  ctx.removeService('miorinDraftGlossary')
  assert.equal(ctx.slots.entries(name).length, 0, 'unmounts standalone fallback when glossary stops')
  dispose()
})

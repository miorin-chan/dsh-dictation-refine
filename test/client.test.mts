import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import { defaults } from '../lib/preferences.js'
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
const browser = {
  window: Object.assign(new EventTarget(), {
    __ModuleLoader__: { load: (item: Module) => registrations.push(item) },
  }),
  AbortController, AbortSignal, URL,
  document: Object.assign(new EventTarget(), { baseURI: 'http://fixture/', hidden: false }),
  fetch: async (_url: URL, _init?: RequestInit): Promise<Response> => { throw Error('Unexpected network call') },
}
runInNewContext(code, browser)

function mount(ui?: Record<string, unknown>) {
  const plugin = registrations[0].factory(key => key === primitives ? ui
    : key === 'react-dom' ? {} : require(key))
  const effects: (() => void)[] = []
  const texts = new Map<string, Labels>()
  const entries = new Set<Entry>()
  const views = new Map<string, (props: { view: string; t: (key: string) => string }) => { type: (p: { t: (k: string) => string }) => unknown; props: { t: (k: string) => string } } | null>()
  const listeners = new Set<() => void>()
  const activity = 'conversation.input.activity'
  const occupants = new Map<Entry, unknown>()
  type Plan = (sessionId: string, signal: AbortSignal, workspaceId?: string) => ReturnType<typeof forEditor>
  type PostProcess = (signal: AbortSignal) => Promise<{ smartOmitPeriod?: boolean; sentenceSeparator?: 'inline' | 'newline' } | undefined>
  let plan!: Plan
  let postProcess!: PostProcess
  function register(entry: Entry, component: unknown) {
    assert.equal(typeof component, 'function')
    entries.add(entry)
    if (entry.name === activity) occupants.set(entry, { component, options: entry, ...entry })
    if (entry.name === 'plugins.bundle.config' && entry.key) views.set(entry.key, component as never)
    return () => { entries.delete(entry); occupants.delete(entry); if (entry.key) views.delete(entry.key) }
  }
  const ordered = () => [...occupants.keys()].sort((a, b) => (a.priority ?? 0) - (b.priority ?? 0)).map(e => occupants.get(e))
  plugin.apply({
    on(name: string, listener: Plan | PostProcess) {
      if (name === 'miorin/dictation-refine/plan') plan = listener as Plan
      else if (name === 'miorin/dictation-refine/post-process') postProcess = listener as PostProcess
      else assert.fail(`Unexpected event ${name}`)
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
  return { texts, entries, views, register, plan, postProcess, notify() { for (const fn of listeners) fn() }, dispose() {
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
  const { plan, postProcess, dispose } = mount()
  const signal = new AbortController().signal
  const requests: object[] = []
  const preferences = { ...defaults, mode: 'auto', provider: 'test', model: 'editor', terms: true, smartOmitPeriod: true, sentenceSeparator: 'newline' as const }
  t.mock.method(browser, 'fetch', async (url: URL, init: RequestInit) => {
    if (url.pathname.endsWith('/plan')) return Response.json({ revision: 7, preferences })
    requests.push(JSON.parse(String(init.body)))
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
  t.mock.method(browser, 'fetch', async () => Response.json({
    revision: 1,
    preferences: { ...defaults, mode: 'raw', smartOmitPeriod: true, sentenceSeparator: 'newline' },
  }))
  assert.equal(await plan('', signal), undefined)
  assert.deepEqual({ ...await postProcess(signal) }, { smartOmitPeriod: true, sentenceSeparator: 'newline' })
  dispose()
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

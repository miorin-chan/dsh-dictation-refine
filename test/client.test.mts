import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
const primitives = '@deepseek-ai/dsh-client-ui-primitives'
const require = createRequire(import.meta.url)
const read = (path: string) => readFile(new URL('../' + path, import.meta.url), 'utf8')
const manifest = JSON.parse(await read('package.json'))
const code = await read(manifest.exports['./client'])
const ns = 'dsh-dictation-refine'
type Entry = { name: string, id?: string, key?: string, locale?: string }
type Module = { id: string, factory(load: (key: string) => unknown): { apply(ctx: unknown): void } }
type Labels = Record<string, Record<string, string>>
const registrations: Module[] = []
const browser = { window: { __ModuleLoader__: { load: (item: Module) => registrations.push(item) } },
  AbortController, AbortSignal, URL, document: { baseURI: 'http://fixture/' },
  fetch: async (_url: URL, _init: RequestInit): Promise<Response> => { throw Error('Unexpected network call') } }
runInNewContext(code, browser)

function mount(ui?: Record<string, unknown>) {
  const plugin = registrations[0].factory(key => key === primitives ? ui : require(key))
  const effects: (() => void)[] = []
  const texts = new Map<string, Labels>()
  const entries = new Set<Entry>()
  plugin.apply({
    on: (name: string) => assert.equal(name, 'miorin/dictation-refine/plan'),
    effect: (install: () => () => void) => effects.push(install()),
    locale: { register(key: string, labels: Labels) {
      assert.ok(!texts.has(key))
      texts.set(key, labels)
      return () => texts.delete(key)
    } },
    slots: {
      inject: (_slot: string, install: () => () => void) => effects.push(install()),
      register(entry: Entry, component: unknown) {
        assert.equal(typeof component, 'function')
        entries.add(entry)
        return () => entries.delete(entry)
      },
    },
  })
  return { texts, entries, dispose() {
    while (effects.length) effects.pop()!()
    assert.equal(texts.size + entries.size, 0)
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

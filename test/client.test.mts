import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import type { SettingsSnapshot } from '../src/lib/preferences.js'
import { choices, needsConsent, pendingPreferences, results, saveRequest, snapshot, unavailable } from '../lib/settings-state.js'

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
runInNewContext(code, { window: { __ModuleLoader__: { load: (item: Module) => registrations.push(item) } } })

function mount(ui?: Record<string, unknown>) {
  const plugin = registrations[0].factory(key => key === primitives ? ui : require(key))
  const effects: (() => void)[] = []
  const texts = new Map<string, Labels>()
  const entries = new Set<Entry>()
  plugin.apply({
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

// Only check shell declarations and registrations. No component or DOM is rendered.
const types = new URL('lib/types/client/', import.meta.resolve(primitives + '/package.json'))
const declarations = await Promise.all(['index.d.ts', 'icons/index.d.ts'].map(path => readFile(new URL(path, types), 'utf8')))
const controls = Object.fromEntries(declarations.flatMap(file => Array.from(file.matchAll(/export (?:declare const |\{ )(\w+)/g), hit => [hit[1], hit[1]])))

test('a standalone module registers settings and one draft button, then releases both', () => {
  assert.equal(registrations.length, 1)
  assert.equal(registrations[0].id, manifest.name)
  assert.equal(manifest.name, '@miorin/' + ns)
  assert.equal(manifest.dependencies, undefined)
  assert.ok(manifest.dsh.client.inject.includes(primitives))
  assert.deepEqual(new Set(Array.from(code.matchAll(/\brequire\("([^"]+)"\)/g), hit => hit[1])), new Set(['react', 'react/jsx-runtime', primitives]))
  assert.doesNotMatch(code, /api\/qwen3-asr|dsh-qwen3-asr|node:fs|node:child_process|\.getUserMedia\(|\.sendMessage\(/)
  for (const key of ['Button', 'Checkbox', 'Switch', 'Modal', 'IconEditOutlineRegular', 'Input', 'Menu', 'Tag',
    'IconChevronDownOutlineRegular', 'SegmentedControl', 'StateDot']) {
    assert.ok(controls[key], key)
  }
  for (const [ui, expected] of [[controls, 2], [{ ...controls, Switch: undefined }, 2],
    [{ ...controls, Checkbox: undefined }, 1], [undefined, 1]] as const) {
    const { entries, dispose } = mount(ui)
    assert.equal(entries.size, expected)
    const [settings, draft] = entries
    assert.equal(settings.name, 'plugins.bundle.config')
    assert.equal(settings.key, manifest.name)
    if (expected === 2) {
      assert.equal(draft.name, 'conversation.composer.dock')
      assert.equal(draft.id, ns + '-draft')
    }
    dispose()
  }
})

test('every language has matching keys, placeholders and working entry points in the packaged guide', async () => {
  const { texts, dispose } = mount(controls)
  const languages = ['de', 'en', 'es', 'fr', 'ja', 'pt', 'ru', 'zh']
  const placeholders = (entry: string) => (entry.match(/\{\w+\}/g) ?? []).sort()
  assert.equal(texts.size, 2)
  for (const [namespace, labels] of texts) {
    assert.deepEqual(Object.keys(labels).sort(), languages)
    for (const [language, translation] of Object.entries(labels)) {
      assert.deepEqual(Object.keys(translation).sort(), Object.keys(labels.en).sort())
      for (const [key, copy] of Object.entries(translation)) {
        assert.ok(copy.trim())
        assert.deepEqual(placeholders(copy), placeholders(labels.en[key]), `${namespace} ${language} ${key}`)
      }
      if (namespace === ns) {
        for (const key of ['cleanup', 'detail', 'support', 'glossManage', 'cancel', 'remove', 'loading', 'manualHint',
          'raw', 'rules', 'apple', 'provider', 'privacy', 'consent', 'conflict', 'last', 'refresh', 'lastRejected']) {
          assert.ok(translation[key], key)
        }
        assert.match(translation.detail, /512/)
        assert.deepEqual(placeholders(translation.consent), ['{model}', '{provider}'])
        continue
      }
      const { meta } = JSON.parse(await read(`locale/${language}.json`))
      assert.ok(meta.title && meta.description)
      assert.equal(meta.detail, `docs/DETAIL.${language}.md`)
      const doc = await read(meta.detail)
      assert.ok(doc.includes(translation.review) && doc.includes(translation.apply), language)
    }
  }
  dispose()
})

const saved: SettingsSnapshot = {
  preferences: { mode: 'rules', rules: { pauses: true, repeats: true, initials: true, spacing: false, fillers: false },
    fallback: 'rules', timeoutMs: 3000, provider: '', model: '' },
  revision: 7, appleAvailable: true, asyncSupported: true, providers: [{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }],
}
const catalog = { provider: 'a', models: [{ id: 'x', name: 'X' }, { id: 'y', name: 'Y' }] }
const target = { ...saved.preferences, mode: 'provider' as const, provider: 'a', model: 'x' }

test('provider consent is specific to a new mode, provider or model and is omitted for other edits', () => {
  const prior = { ...saved, preferences: target }
  const changed = { ...target, timeoutMs: 500 }
  for (const before of [saved, { ...saved, preferences: { ...target, mode: 'raw' as const } },
    { ...saved, preferences: { ...target, provider: 'b' } }, { ...saved, preferences: { ...target, model: 'y' } }]) {
    assert.equal(needsConsent(before.preferences, target), true)
    assert.equal(saveRequest(before, target, catalog, false), undefined)
    assert.deepEqual(saveRequest(before, target, catalog, true), { preferences: target, revision: 7, consent: true })
  }
  assert.deepEqual(saveRequest(prior, changed, catalog, false), { preferences: changed, revision: 7 })
  assert.deepEqual(saveRequest(prior, saved.preferences, undefined, true), { preferences: { ...target, mode: 'rules' }, revision: 7 })
})

test('switching away retains a pending provider in the editor only and returning still requires consent', () => {
  const original = { ...saved.preferences, provider: 'b', model: 'previous' }
  const prior = { ...saved, preferences: original }
  for (const mode of ['raw', 'rules', 'apple'] as const) {
    const draft = { ...target, mode }
    assert.deepEqual(pendingPreferences(original, draft), { ...original, mode })
    assert.deepEqual(saveRequest(prior, draft, undefined, true), { preferences: { ...original, mode }, revision: 7 })
    const returned = { ...draft, mode: 'provider' as const }
    assert.deepEqual(returned, target)
    assert.equal(saveRequest(prior, returned, catalog, false), undefined)
    assert.deepEqual(saveRequest(prior, returned, catalog, true), { preferences: target, revision: 7, consent: true })
  }
})

test('an unavailable mode, a stale provider list or a missing model cannot authorize a save', () => {
  const offline = { ...saved, asyncSupported: false }
  assert.equal(unavailable(offline, 'raw'), undefined)
  assert.equal(unavailable(offline, 'rules'), undefined)
  assert.equal(unavailable(offline, 'apple'), 'needsAsync')
  assert.equal(unavailable(offline, 'provider'), 'needsAsync')
  assert.equal(unavailable({ ...saved, providers: [] }, 'provider'), 'needsProvider')
  assert.equal(unavailable({ ...saved, appleAvailable: false }, 'apple'), 'needsApple')
  for (const list of [undefined, { ...catalog, provider: 'b' }, { ...catalog, models: [] }]) {
    assert.equal(saveRequest(saved, target, list, true), undefined)
  }
  for (const state of [offline, { ...saved, providers: [saved.providers[1]] }]) {
    assert.equal(saveRequest(state, target, catalog, true), undefined)
  }
  assert.equal(saveRequest(saved, { ...target, model: 'unlisted' }, catalog, true), undefined)
  assert.equal(saveRequest({ ...saved, appleAvailable: false }, { ...target, mode: 'apple' }, catalog, true), undefined)
})

test('settings validate result codes, catalogs and whole milliseconds at both bounds', () => {
  for (const last of [...results, undefined]) assert.ok(snapshot({ ...saved, last }))
  for (const patch of [{ last: 'invented' }, { revision: -1 }, { providers: [null] }, { preferences: null },
    { preferences: { ...target, rules: {} } }, { preferences: { ...target, model: '' } }]) {
    assert.equal(snapshot({ ...saved, ...patch }), false)
  }
  assert.ok(choices(catalog.models))
  assert.equal(choices([...catalog.models, catalog.models[0]]), false)
  for (const timeoutMs of [499, 500, 3000.5, 15000, 15001, NaN]) {
    const next = { ...target, timeoutMs }
    const valid = timeoutMs === 500 || timeoutMs === 15000
    assert.equal(snapshot({ ...saved, preferences: next }), valid)
    assert.equal(!!saveRequest(saved, next, catalog, true), valid)
  }
})

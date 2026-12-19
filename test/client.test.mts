import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import type { SettingsSnapshot } from '../src/lib/preferences.js'
import { choices, needsConsent, pendingPreferences, rulePanel, saveRequest, snapshot, unavailable } from '../lib/settings-state.js'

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

// Read the target shell's actual control names. No browser or microphone is required here.
const types = new URL('lib/types/client/', import.meta.resolve(primitives + '/package.json'))
const declarations = await Promise.all(['index.d.ts', 'icons/index.d.ts'].map(path => readFile(new URL(path, types), 'utf8')))
const controls = Object.fromEntries(declarations.flatMap(file => Array.from(file.matchAll(/export (?:declare const |\{ )(\w+)/g), hit => [hit[1], hit[1]])))

test('settings, the optional draft button and independent warning all release on disposal', () => {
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
  for (const [ui, expected] of [[controls, 3], [{ ...controls, Switch: undefined }, 3],
    [{ ...controls, Checkbox: undefined }, 2], [undefined, 2]] as const) {
    const { entries, dispose } = mount(ui)
    assert.equal(entries.size, expected)
    const bySlot = new Map([...entries].map(entry => [entry.name, entry]))
    assert.equal(bySlot.get('plugins.bundle.config')?.key, manifest.name)
    assert.equal(bySlot.get('conversation.composer.dock')?.id, expected === 3 ? ns + '-draft' : undefined)
    const warning = bySlot.get('conversation.input.right')
    assert.equal(warning?.id, ns + '-warning')
    assert.equal(warning?.locale, ns + '-warning')
    dispose()
  }
})

test('a registered native recorder delegates to the same editor and leaves a passive notice only until the draft changes', async t => {
  const activity = 'conversation.input.activity'
  const right = 'conversation.input.right'
  const actions = { hooks: {}, createRecording() {}, async transcribe() {
    return { ok: true, value: { text: '先提交', dictationAdvisories: [{ before: '先别提交', after: '先提交' }] } }
  } }
  const native = { component() {}, locale: 'voice-input', options: { priority: 0 }, inject: () => actions }
  let original: typeof native | undefined
  let delegate: typeof native | undefined
  let demoted = false, registered = 0
  let reconcile: (() => void) | undefined
  let warning: Function | undefined
  const effects: (() => void)[] = []
  const react = { ...require('react'), useMemo: (read: Function) => read(), useEffect: (run: Function) => run(),
    useSyncExternalStore: (_subscribe: Function, read: Function) => read() }
  const plugin = registrations[0].factory(key => key === primitives ? controls : key === 'react' ? react : require(key))
  plugin.apply({
    effect: (install: Function) => effects.push(install()), locale: { register: () => () => {} },
    slots: {
      inject: (_name: string, install: Function) => effects.push(install()),
      subscribe(name: string, listener: () => void) {
        assert.equal(name, activity)
        reconcile = listener
        return () => { reconcile = undefined }
      },
      entriesOfSlot: () => [delegate && !demoted ? delegate : original].filter(Boolean),
      entries: () => [original, delegate].filter(Boolean),
      register(options: Entry & { priority: number, inject: () => typeof actions }, component: Function) {
        if (options.name === right) warning = component
        if (options.name !== activity) return () => {}
        assert.equal(options.priority, -1)
        assert.equal(options.inject(), actions)
        registered++
        delegate = { options, component, locale: options.locale, inject: options.inject } as typeof native
        return () => { delegate = undefined }
      },
    },
  })
  assert.equal(registered, 0)
  original = { ...native, locale: 'other-plugin' }
  reconcile!()
  assert.equal(registered, 0)
  original = native
  reconcile!()
  reconcile!()
  assert.equal(registered, 1)
  let draftRev = 0
  const inputActions = { captureInsertion: () => ({ draftRev }), insertText() { draftRev++; return true } }
  const props = { inputActions, sessionId: 'test', t: (key: string) => key,
    useInput: (read: Function) => read({ draftRev }), ...actions }
  const recording = (delegate!.component as Function)(props)
  assert.equal(recording.type, native.component)
  assert.equal(recording.props.createRecording, actions.createRecording)
  const { value } = await recording.props.transcribe({}, t.signal)
  assert.equal(warning!(props), null)
  assert.equal(recording.props.inputActions.insertText(value.text, { draftRev }), true)
  const tooltip = warning!(props)
  assert.equal(tooltip.type, 'Tooltip')
  assert.ok(tooltip.props.portal && tooltip.props.openOnClick)
  assert.match(tooltip.props.label, /先别提交 → 先提交/)
  const button = tooltip.props.children
  assert.equal(button.type, 'Button')
  assert.equal(button.props.type, 'button')
  assert.equal(button.props.children.type, 'IconWarningTriangleOutlineRegular')
  let prevent = false
  button.props.onMouseDown({ preventDefault() { prevent = true } })
  assert.ok(prevent)
  draftRev++
  assert.equal(warning!(props), null)
  demoted = true
  reconcile!()
  reconcile!()
  assert.equal(delegate, undefined)
  assert.equal(registered, 1)
  demoted = false
  original = { ...native }
  reconcile!()
  assert.equal(registered, 2)
  while (effects.length) effects.pop()!()
  assert.equal(reconcile, undefined)
  assert.equal(delegate, undefined)
})

test('every language has matching keys, placeholders and working entry points in the packaged guide', async () => {
  const { texts, dispose } = mount(controls)
  const languages = ['de', 'en', 'es', 'fr', 'ja', 'pt', 'ru', 'zh']
  const placeholders = (entry: string) => (entry.match(/\{\w+\}/g) ?? []).sort()
  assert.equal(texts.size, 3)
  assert.ok(texts.has(ns + '-warning'))
  for (const [namespace, labels] of texts) {
    assert.deepEqual(Object.keys(labels).sort(), languages)
    for (const [language, translation] of Object.entries(labels)) {
      assert.deepEqual(Object.keys(translation).sort(), Object.keys(labels.en).sort())
      for (const [key, copy] of Object.entries(translation)) {
        assert.ok(copy.trim())
        assert.deepEqual(placeholders(copy), placeholders(labels.en[key]), `${namespace} ${language} ${key}`)
      }
      if (namespace === ns + '-warning') {
        for (const key of ['title', 'before', 'after']) assert.ok(translation[key], key)
        continue
      }
      if (namespace === ns) {
        for (const key of ['cleanup', 'detail', 'support', 'glossManage', 'cancel', 'remove', 'loading', 'manualHint',
          'raw', 'rules', 'apple', 'provider', 'privacy', 'consent', 'renewConsent', 'conflict', 'last', 'refresh', 'fallbackRules',
          'lastPolished', 'lastUnchanged', 'lastFailed', 'lastTimeout', 'lastRules']) {
          assert.ok(translation[key], key)
        }
        assert.doesNotMatch(translation.detail, /512/)
        assert.equal(translation.lastRejected, undefined)
        assert.equal(translation.lastProtected, undefined)
        if (language === 'zh') {
          assert.match(translation.privacy, /敏感/)
          assert.match(translation.consent, /完整/)
          assert.match(translation.fallbackHint, /空白/)
        }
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
    assert.deepEqual(saveRequest(before, target, catalog, true), { preferences: target, revision: 7, consent: 'full-transcript' })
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
    assert.deepEqual(saveRequest(prior, returned, catalog, true), { preferences: target, revision: 7, consent: 'full-transcript' })
  }
})

test('only show and save rules when they run directly or on model failure', () => {
  const rules = { ...saved.preferences.rules, spacing: true }
  for (const mode of ['raw', 'rules', 'apple', 'provider'] as const) {
    for (const fallback of ['raw', 'rules'] as const) {
      const draft = { ...target, mode, fallback, rules }
      const model = mode === 'provider' || mode === 'apple'
      const heading = mode === 'rules' ? 'basic' : model && fallback === 'rules' ? 'fallbackRules' : undefined
      assert.equal(rulePanel(draft), heading)
      const request = saveRequest(saved, draft, catalog, true)
      assert.deepEqual(request?.preferences.rules, heading ? rules : saved.preferences.rules)
      assert.equal(request?.preferences.fallback, model ? fallback : saved.preferences.fallback)
    }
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
  for (const last of ['rules', 'polished', 'unchanged', 'failed', 'timeout', undefined]) assert.ok(snapshot({ ...saved, last }))
  for (const patch of [{ last: 'invented' }, { last: 'rejected' }, { last: 'protected' },
    { revision: -1 }, { providers: [null] }, { preferences: null }, { renewConsent: 'false' },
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

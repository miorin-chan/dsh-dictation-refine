import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import type { SettingsSnapshot } from '../src/lib/preferences.js'
import { compileTerms } from '../lib/glossary.js'
import { needsConsent } from '../lib/preferences.js'
import { choices, displayedMode, modeOptions, pendingPreferences, polishControl, rulePanel, saveRequest, settingsWriter, snapshot, unavailable } from '../lib/settings-state.js'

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

test('without voice input one compact draft entry remains and all resources release on disposal', () => {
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
    const bySlot = new Map([...entries].map(entry => [entry.name, entry]))
    assert.equal(bySlot.get('plugins.bundle.config')?.key, manifest.name)
    assert.equal(bySlot.get('conversation.input.right')?.id, expected === 2 ? ns + '-draft' : undefined)
    assert.equal(bySlot.has('conversation.composer.dock'), false)
    dispose()
  }
})

test('the recorder shares one adjacent control for refinement, progress, undo, redo and warning badges', async t => {
  const activity = 'conversation.input.activity'
  let fail = false
  const ticket = 'a'.repeat(64)
  const edited = { text: '先提交', dictationAdvisories: [{ before: '先别提交', after: '先提交' }] }
  let result: { text: string, dictationOriginal?: string, dictationAdvisories?: typeof edited.dictationAdvisories } =
    { ...edited, dictationOriginal: '先别提交' }
  let watcher: (() => void) | undefined
  let selected = 'qwen3-asr-1.7b'
  const speechReadiness = {
    getSnapshot: () => ({ catalog: { selection: { providerId: selected } } }),
    subscribe(listener: () => void) { watcher = listener; return () => { watcher = undefined } },
  }
  const actions = { hooks: { speechReadiness }, createRecording() {}, async transcribe() {
    return { ok: true, value: fail ? { text: '先别提交', dictationRetry: ticket } : result }
  } }
  const native = { component() {}, locale: 'voice-input', options: { priority: 0 }, inject: () => actions }
  let original: typeof native | undefined
  let delegate: typeof native | undefined
  let demoted = false, registered = 0
  let reconcile: (() => void) | undefined
  const effects: (() => void)[] = []
  const react = { ...require('react'), useCallback: (fn: Function) => fn, useMemo: (read: Function) => read(), useEffect: (run: Function) => run(),
    useState: (initial: unknown) => [initial, () => {}], useSyncExternalStore: (_subscribe: Function, read: Function) => read() }
  const plugin = registrations[0].factory(key => key === primitives ? controls : key === 'react' ? react : require(key))
  plugin.apply({
    effect: (install: Function) => effects.push(install()), locale: { register: () => () => {}, bind: () => (key: string) => key },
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
        assert.notEqual(options.name, 'conversation.composer.dock')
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
  let draftRev = 0, end = 0
  const inputActions = { captureInsertion: () => ({ draftRev, end, start: end }),
    insertText(text: string, span: { start: number }) { end = span.start + text.length; draftRev++; return true } }
  const props = { inputActions, sessionId: 'test', t: (key: string) => key, onActiveChange() {},
    useInput: (read: Function) => read({ draftRev }), ...actions }
  const [recording, control] = (delegate!.component as Function)(props).props.children
  const action = () => control.type(control.props)
  assert.equal(recording.type, native.component)
  assert.equal(recording.props.createRecording, actions.createRecording)
  const { value } = await recording.props.transcribe({}, t.signal)
  assert.equal(action(), null)
  assert.equal(recording.props.inputActions.insertText(value.text, inputActions.captureInsertion()), true)
  const tooltip = action()
  assert.equal(tooltip.type, 'Tooltip')
  assert.ok(tooltip.props.portal && !tooltip.props.openOnClick)
  assert.equal(tooltip.props.label, 'undo')
  const button = tooltip.props.children
  assert.equal(button.type, 'Button')
  assert.equal(button.props.type, 'button')
  assert.equal(button.props.children.type, 'svg')
  assert.equal(button.props.children.props.children[1].type, 'circle')
  assert.equal(button.props['aria-label'], 'undo · title')
  button.props.onClick()
  assert.equal(action().props.label, 'redo')
  assert.equal(action().props.children.props['aria-label'], 'redo')
  assert.equal(action().props.children.props.children.props.children[1], false)
  action().props.children.props.onClick()
  assert.equal(action().props.label, tooltip.props.label)
  let prevent = false
  button.props.onMouseDown({ preventDefault() { prevent = true } })
  assert.ok(prevent)
  draftRev++
  assert.equal(action(), null)
  const prefix = '讲话🌊'.repeat(1200)
  result = { text: prefix + '。', dictationOriginal: prefix }
  await recording.props.transcribe({}, t.signal)
  recording.props.inputActions.insertText(result.text, inputActions.captureInsertion())
  assert.equal(action().props.label, 'undo')
  assert.equal(action().props.children.props['aria-label'], 'undo')
  assert.equal(action().props.children.props.children.props.children[1], false)
  action().props.children.props.onClick()
  assert.equal(action().props.label, 'redo')
  result = edited
  await recording.props.transcribe({}, t.signal)
  recording.props.inputActions.insertText(result.text, inputActions.captureInsertion())
  assert.equal(action().props.openOnClick, true)
  assert.match(action().props.label, /先别提交 → 先提交/)
  recording.props.onActiveChange(true)
  fail = true
  const failed = await recording.props.transcribe({}, t.signal)
  assert.equal(action(), null)
  recording.props.inputActions.insertText(failed.value.text, inputActions.captureInsertion())
  const retry = action().props.children
  assert.equal(retry.props.children.type, 'IconSparkleRegular')
  assert.equal(retry.props.type, 'button')
  const request = Promise.withResolvers<Response>()
  const fetch = t.mock.method(browser, 'fetch', () => request.promise)
  retry.props.onClick()
  retry.props.onClick()
  assert.equal(fetch.mock.callCount(), 1)
  const [url, init] = fetch.mock.calls[0].arguments
  assert.equal(url.pathname, '/api/dictation-refine/retry')
  assert.deepEqual(JSON.parse(String(init.body)), { text: failed.value.text, ticket })
  assert.equal(action().props.children.props.children.type, 'StateDot')
  assert.equal(action().props.children.props.children.props.state, 'ongoing')
  assert.equal(action().props.children.props['aria-disabled'], true)
  assert.equal(action().props.children.props.onClick, undefined)
  request.resolve(new Response(null, { status: 503 }))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(action().props.children.props.children.type, 'IconRefreshOutlineRegular')
  assert.equal(action().props.label, 'failed')
  fetch.mock.mockImplementation(async () => Response.json(edited))
  action().props.children.props.onClick()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(action().props.children.props.children.props.children[1].type, 'circle')
  assert.equal(action().props.label, tooltip.props.label)
  action().props.children.props.onClick()
  assert.equal(action().props.label, 'redo')
  action().props.children.props.onClick()
  assert.equal(fetch.mock.callCount(), 2)
  recording.props.onActiveChange(true)
  assert.equal(action(), null)
  const audio = { audioBase64: 'YWJj', language: 'zh', providerId: selected }
  assert.deepEqual((await recording.props.transcribe(audio, t.signal)).value, failed.value)
  assert.equal(fetch.mock.callCount(), 2)
  selected = 'other'
  watcher!()
  const requestOther = { ...audio, providerId: selected }
  fetch.mock.mockImplementation(async () => Response.json({ ok: true, value: failed.value }))
  const other = await recording.props.transcribe({ ...requestOther, text: 'unrelated' }, t.signal)
  const [path, options] = fetch.mock.calls[2].arguments
  assert.equal(path.pathname, '/api/dictation-refine/transcribe')
  assert.equal(options.signal, t.signal)
  assert.deepEqual(JSON.parse(String(options.body)), requestOther)
  assert.equal(action(), null)
  assert.ok(recording.props.inputActions.insertText(other.value.text, inputActions.captureInsertion()))
  assert.equal(action().props.label, 'retry')
  assert.equal(fetch.mock.callCount(), 3)
  fetch.mock.mockImplementation(async () => Response.json(edited))
  action().props.children.props.onClick()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(fetch.mock.calls[3].arguments[0].pathname, '/api/dictation-refine/retry')
  assert.equal(action().props.label, 'undo')
  action().props.children.props.onClick()
  assert.equal(action().props.label, 'redo')
  action().props.children.props.onClick()
  assert.equal(fetch.mock.callCount(), 4)
  for (const status of [403, 404, 204]) {
    fetch.mock.mockImplementation(async () => new Response(null, { status }))
    assert.deepEqual((await recording.props.transcribe(requestOther, t.signal)).value, failed.value)
  }
  fetch.mock.mockImplementation(async () => new Response(null, { status: 503 }))
  await assert.rejects(recording.props.transcribe(requestOther, t.signal), /503/)
  const denied = { ok: false, error: { code: 'speech/transcription-failed', details: { code: 'sign-in-required' } } }
  fetch.mock.mockImplementation(async () => Response.json(denied))
  assert.deepEqual(await recording.props.transcribe(requestOther, t.signal), denied)
  demoted = true
  reconcile!()
  reconcile!()
  assert.equal(delegate, undefined)
  assert.equal(watcher, undefined)
  assert.equal(registered, 1)
  demoted = false
  original = { ...native }
  reconcile!()
  assert.equal(registered, 2)
  while (effects.length) effects.pop()!()
  assert.equal(reconcile, undefined)
  assert.equal(delegate, undefined)
})

test('a single candidate can be deferred, kept or confirmed in the native menu without losing undo', async t => {
  const phrase = '把我的绘画改个名字。'
  const refined = '请' + phrase
  const sessionId = 'fixture'
  const glossary = { workspaceId: null, version: 'v1' }
  // Run the bundled components with a resolved glossary and synchronous layout effects.
  // The desktop integration test covers the actual glossary transport.
  const state: unknown[] = [{ ...glossary, sessionId, projection: null, index: compileTerms([]) }]
  let cursor = 0
  const react = { ...require('react'), useCallback: (fn: Function) => fn, useMemo: (run: Function) => run(),
    useEffect() {}, useLayoutEffect: (run: Function) => run(), useSyncExternalStore: (_subscribe: Function, read: Function) => read(),
    useState(initial: unknown) {
      const index = cursor++
      if (index >= state.length) state[index] = initial
      return [state[index], (value: unknown) => { state[index] = value }]
    } }
  const plugin = registrations[0].factory(key => key === primitives ? controls : key === 'react' ? react : require(key))
  const actions = { hooks: {}, createRecording() {}, async transcribe() {
    return { ok: true, value: { text: refined, dictationOriginal: phrase } }
  } }
  const native = { component() {}, locale: 'voice-input', options: { priority: 0 }, inject: () => actions }
  const input = { focus: t.mock.fn(), notify: t.mock.fn() }
  const session = { get: (key: string) => key === 'conversation' && { input: { for: (ctx: unknown) => ctx === session && input } } }
  const effects: Function[] = []
  let recording!: Function
  plugin.apply({
    get: (key: string) => key === 'sessions' && { scope: (id: string) => id === sessionId && session },
    effect: (install: Function) => effects.push(install()), locale: { register: () => () => {}, bind: () => (key: string) => key },
    slots: { inject: (_: string, install: Function) => effects.push(install()), subscribe: () => () => {},
      entries: () => [native], entriesOfSlot: () => [native], register(options: Entry, component: Function) {
        if (options.name === 'conversation.input.activity') recording = component
        return () => {}
      } },
  })
  let draftRev = 0, draft = ''
  const inputActions = { captureInsertion: () => ({ draftRev, end: draft.length, start: draft.length }),
    insertText(text: string, span: { start: number, end: number, draftRev: number }) {
      if (span.draftRev !== draftRev) return false
      draft = draft.slice(0, span.start) + text + draft.slice(span.end)
      draftRev++
      return true
    } }
  cursor = state.length
  const [voice, action, review] = recording({ sessionId, inputActions, ...actions, useInput: (read: Function) =>
    read({ draft, draftRev, phase: 'plain', occurrences: [] }), useWorkspaces: () => null, useChat: () => '' }).props.children
  state.length = 1
  const render = () => { cursor = 0; return review.type(review.props)?.props.children[0] }
  const insert = async () => {
    const { value } = await voice.props.transcribe({}, t.signal)
    assert.ok(voice.props.inputActions.insertText(value.text, { start: 0, end: draft.length, draftRev }))
    assert.equal(action.type(action.props).props.label, 'undo')
  }
  const openMenu = () => {
    const trigger = render()
    assert.equal(trigger.type, 'Menu')
    assert.equal(trigger.props.anchor.props.children, '会话？')
    trigger.props.anchor.props.onClick()
    const menu = render().props
    assert.ok(menu.open && menu.portal && menu.autoFocus)
    assert.equal(menu.items[0].id, 'keep')
    return menu
  }
  assert.equal(render(), undefined)
  await insert()
  openMenu().onClose()
  assert.equal(render().props.open, false)
  await openMenu().onSelect('keep')
  assert.equal(render(), undefined)
  assert.equal(draft, refined)
  assert.equal(input.focus.mock.callCount(), 1)
  await insert()
  const fetch = t.mock.method(browser, 'fetch', async () => Response.json({ ...glossary, version: 'v2' }))
  await openMenu().onSelect('adopt')
  assert.deepEqual([...input.notify.mock.calls[0].arguments], ['error', 'glossaryStale'])
  assert.equal(draft, refined)
  const ready = Promise.withResolvers<Response>()
  fetch.mock.mockImplementation(() => ready.promise)
  const adoption = openMenu().onSelect('adopt')
  assert.equal(input.focus.mock.callCount(), 3)
  assert.equal(draft, refined)
  ready.resolve(Response.json(glossary))
  await adoption
  assert.equal(input.focus.mock.callCount(), 3)
  assert.equal(draft, refined.replace('绘画', '会话'))
  assert.equal(render(), undefined)
  action.type(action.props).props.children.props.onClick()
  assert.equal(draft, phrase)
  action.type(action.props).props.children.props.onClick()
  assert.equal(draft, refined.replace('绘画', '会话'))
  assert.equal(render(), undefined)
  assert.equal(fetch.mock.callCount(), 2)
  while (effects.length) effects.pop()!()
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
        for (const key of ['title', 'before', 'after', 'retry', 'busy', 'failed', 'undo', 'redo']) assert.ok(translation[key], key)
        continue
      }
      if (namespace === ns) {
        for (const key of ['cleanup', 'detail', 'support', 'glossManage', 'cancel', 'remove', 'loading', 'manualHint',
          'raw', 'rules', 'apple', 'provider', 'privacy', 'consent', 'renewConsent', 'conflict', 'last', 'refresh', 'restartRequired',
          'lastPolished', 'lastUnchanged', 'lastFailed', 'lastTimeout', 'lastRules', 'lastManual',
          'autoPolish', 'manualOnly', 'manualDetail', 'autoLabel', 'manualLabel', 'manualConsent']) {
          assert.ok(translation[key], key)
        }
        assert.doesNotMatch(translation.detail, /512/)
        assert.equal(translation.lastRejected, undefined)
        assert.equal(translation.lastProtected, undefined)
        assert.equal(translation.fallback, undefined)
        assert.equal(translation.fallbackHint, undefined)
        assert.equal(translation.fallbackRules, undefined)
        if (language === 'zh') {
          assert.match(translation.privacy, /敏感/)
          assert.match(translation.consent, /完整/)
          assert.match(translation.detail, /听写/)
          assert.match(translation.detail, /原文/)
          assert.equal(translation.autoPolish, '是否自动润色')
          assert.match(translation.manualDetail, /听写/)
          assert.match(translation.manualDetail, /原文/)
        }
        assert.deepEqual(placeholders(translation.consent), ['{model}', '{provider}'])
        assert.deepEqual(placeholders(translation.manualConsent), ['{model}', '{provider}'])
        continue
      }
      const { meta } = JSON.parse(await read(`locale/${language}.json`))
      assert.ok(meta.title && meta.description)
      assert.equal(meta.detail, `docs/DETAIL.${language}.md`)
      const doc = await read(meta.detail)
      assert.doesNotMatch(doc, /Apple|macOS|Swift/, language)
      const retry = texts.get(ns + '-warning')![language].retry
      assert.ok([retry, translation.draft, translation.apply].every(name => doc.includes(name)), language)
    }
  }
  dispose()
})

const saved: SettingsSnapshot = {
  preferences: { mode: 'rules', rules: { pauses: true, repeats: true, initials: true, spacing: false, fillers: false },
    autoPolish: true, timeoutMs: 3000, provider: '', model: '' },
  revision: 7, retrySupported: true, macHost: true, appleAvailable: true, asyncSupported: true, manualOnly: false,
  providers: [{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }],
}
const catalog = { provider: 'a', models: [{ id: 'x', name: 'X' }, { id: 'y', name: 'Y' }] }
const target = { ...saved.preferences, mode: 'provider' as const, provider: 'a', model: 'x' }

test('manual-only engines project a locked switch without changing the saved Qwen setting or widening consent', () => {
  for (const mode of ['provider', 'apple'] as const) for (const autoPolish of [true, false]) {
    const preferences = { ...target, mode, autoPolish }
    const other = { ...saved, manualOnly: true, preferences }
    assert.ok(snapshot(other))
    assert.deepEqual(polishControl(other, preferences), { checked: false, disabled: true, description: 'manualOnly' })
    const edit = { ...preferences, timeoutMs: 1100 }
    assert.deepEqual(saveRequest(other, edit, catalog, false), { preferences: edit, revision: saved.revision })
    assert.equal(polishControl(saved, preferences).checked, autoPolish)
  }
  const incoming = { ...saved, manualOnly: true }
  assert.deepEqual(modeOptions(incoming).map(option => option.value), ['raw', 'apple', 'provider'])
  assert.equal(displayedMode(incoming, saved.preferences), 'raw')
  assert.equal(saveRequest(incoming, saved.preferences, undefined, false), undefined)
  assert.equal(displayedMode(saved, saved.preferences), 'rules')
  assert.equal(snapshot({ ...incoming, manualOnly: 'false' }), false)
  assert.equal(snapshot({ ...incoming, manualOnly: undefined }), false)
  assert.equal(snapshot({ ...incoming, asyncSupported: false }), false)
  for (const state of [incoming, { ...incoming, preferences: { ...target, model: 'y' } }]) {
    assert.equal(saveRequest(state, target, catalog, false), undefined)
    const accepted = saveRequest(state, target, catalog, true)!
    assert.deepEqual(accepted.preferences, { ...target, autoPolish: false })
    assert.equal(saveRequest({ ...saved, preferences: accepted.preferences }, target, catalog, false), undefined)
  }
})

test('autosave sends only complete, authorized edits and does not re-save the returned snapshot', async () => {
  const writes: unknown[] = []
  const writer = settingsWriter(saved, async body => {
    writes.push(body)
    return { ...saved, preferences: body.preferences, revision: body.revision + 1 }
  }, () => {})
  await writer(saved.preferences, undefined, false)
  await writer({ ...target, model: '' }, catalog, false)
  await writer(target, undefined, true)
  await writer(target, catalog, false)
  assert.deepEqual(writes, [])
  await writer(target, catalog, true)
  await writer(target, catalog, false)
  await writer({ ...target, timeoutMs: 400 }, catalog, false)
  const manual = { ...target, autoPolish: false }
  await writer(manual, undefined, false)
  await writer(target, catalog, false)
  assert.deepEqual(writes, [
    { revision: 7, preferences: target, consent: 'full-transcript' },
    { revision: 8, preferences: manual },
  ])
})

test('autosave drains rapid edits on the returned revision even after the panel stops rendering', async () => {
  const first = Promise.withResolvers<void>()
  const writes: number[] = []
  const apple = { ...saved.preferences, mode: 'apple' as const }
  let final = apple
  const submit = settingsWriter({ ...saved, preferences: apple }, async body => {
    writes.push(body.revision)
    if (writes.length === 1) await first.promise
    return { ...saved, preferences: body.preferences, revision: body.revision + 1 }
  }, next => { final = next.preferences })
  const work = submit({ ...apple, timeoutMs: 700 }, undefined, false)
  await submit({ ...apple, timeoutMs: 1200 }, undefined, false)
  const latest = { ...apple, timeoutMs: 1200, autoPolish: false }
  await submit(latest, undefined, false)
  await submit({ ...latest, mode: 'raw' }, undefined, false)
  assert.deepEqual(writes, [7])
  first.resolve()
  await work
  assert.deepEqual(writes, [7, 8, 9])
  assert.deepEqual(final, { ...latest, mode: 'raw' })
})

test('autosave stops on conflict instead of replaying pending changes on the wrong revision', async () => {
  const write = Promise.withResolvers<SettingsSnapshot>()
  let calls = 0
  const submit = settingsWriter(saved, async () => { calls++; return write.promise }, () => assert.fail('unexpected commit'))
  const work = submit({ ...saved.preferences, mode: 'raw' }, undefined, false)
  await submit(saved.preferences, undefined, false)
  write.reject(new Error('conflict'))
  await assert.rejects(work, /conflict/)
  assert.equal(calls, 1)
})

test('turning automatic refinement off keeps the selected model even offline, enabling it again needs consent', () => {
  const manual = { ...target, autoPolish: false }
  const offline = { ...saved, preferences: target, providers: [] }
  assert.deepEqual(saveRequest(offline, manual, undefined, false), { preferences: manual, revision: 7 })
  assert.equal(saveRequest(offline, { ...manual, model: 'other' }, undefined, false), undefined)
  assert.equal(saveRequest(saved, manual, catalog, false), undefined)
  const prior = { ...saved, preferences: manual }
  assert.equal(saveRequest(prior, target, catalog, false), undefined)
  assert.deepEqual(saveRequest(prior, target, catalog, true), { preferences: target, revision: 7, consent: 'full-transcript' })
  const apple = { ...saved.preferences, mode: 'apple' as const, autoPolish: false }
  assert.deepEqual(saveRequest(saved, apple, undefined, false), { preferences: apple, revision: 7 })
  for (const mode of ['rules', 'raw'] as const) {
    assert.equal(pendingPreferences(manual, { ...target, mode }).autoPolish, false)
  }
})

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

test('only the independent rules mode displays or saves changes to the rules', () => {
  const rules = { ...saved.preferences.rules, spacing: true }
  for (const mode of ['raw', 'rules', 'apple', 'provider'] as const) {
    const draft = { ...target, mode, rules, timeoutMs: 6000 }
    assert.equal(rulePanel(draft), mode === 'rules' ? 'basic' : undefined)
    const request = saveRequest(saved, draft, catalog, true)
    assert.ok(request)
    assert.deepEqual(request.preferences.rules, mode === 'rules' ? rules : saved.preferences.rules)
    assert.equal(request.preferences.timeoutMs, mode === 'provider' || mode === 'apple' ? 6000 : saved.preferences.timeoutMs)
    assert.ok(!('fallback' in request.preferences))
  }
})

test('only stored settings can contain a recognized legacy fallback', async () => {
  const { defaults, isPreferences, parseStoredPreferences } = await import('../lib/preferences.js')
  assert.deepEqual(defaults(true), saved.preferences)
  assert.deepEqual(parseStoredPreferences(target), target)
  const { autoPolish, ...legacy } = target
  assert.equal(autoPolish, true)
  assert.deepEqual(parseStoredPreferences(legacy), target)
  assert.equal(snapshot({ ...saved, preferences: legacy }), false)
  for (const autoPolish of [null, undefined, 1, 'false']) {
    assert.equal(parseStoredPreferences({ ...legacy, autoPolish }), undefined)
  }
  for (const fallback of ['rules', 'raw']) {
    const old = { ...legacy, fallback }
    assert.deepEqual(parseStoredPreferences(old), target)
    assert.equal(isPreferences(old), false)
    assert.equal(snapshot({ ...saved, preferences: old }), false)
    assert.equal(saveRequest(saved, old, catalog, true), undefined)
    assert.equal(parseStoredPreferences({ ...old, extra: true }), undefined)
    assert.equal(parseStoredPreferences({ ...old, model: '' }), undefined)
  }
  for (const fallback of [undefined, null, true, '', 'other']) {
    assert.equal(parseStoredPreferences({ ...legacy, fallback }), undefined)
  }
})

test('a mismatched host cannot enable settings or submit an authorized model request', () => {
  for (const retrySupported of [undefined, false, 'true', 1]) {
    const old = { ...saved, retrySupported }
    assert.equal(snapshot(old), false)
    assert.equal(saveRequest(old as SettingsSnapshot, target, catalog, true), undefined)
  }
})

test('only a Mac host offers Apple and its availability explanation', () => {
  const other = { ...saved, macHost: false, appleAvailable: false }
  assert.ok(snapshot(other))
  for (const asyncSupported of [true, false]) {
    const options = modeOptions({ ...other, asyncSupported })
    assert.deepEqual(options.map(item => item.value), ['raw', 'rules', 'provider'])
    assert.deepEqual(options.map(item => item.reason).filter(Boolean), asyncSupported ? [] : ['needsAsync'])
  }
  assert.deepEqual(modeOptions({ ...other, providers: [] }).at(-1), { value: 'provider', reason: 'needsProvider' })
  const apple = { ...saved.preferences, mode: 'apple' as const }
  assert.equal(saveRequest(other, apple, undefined, false), undefined)
  const offline = { ...saved, appleAvailable: false, preferences: apple }
  const manual = { ...apple, autoPolish: false }
  assert.deepEqual(saveRequest(offline, manual, undefined, false), { preferences: manual, revision: 7 })
  assert.equal(saveRequest({ ...offline, preferences: manual }, apple, undefined, false), undefined)
  assert.equal(snapshot({ ...other, appleAvailable: true }), false)
  assert.equal(snapshot({ ...other, preferences: apple }), false)
  for (const macHost of [undefined, 'false', null, 0]) assert.equal(snapshot({ ...other, macHost }), false)
  for (const appleAvailable of [true, false]) {
    const mac = { ...saved, appleAvailable, preferences: apple }
    assert.ok(snapshot(mac))
    const options = modeOptions(mac)
    assert.deepEqual(options.map(item => item.value), ['raw', 'rules', 'apple', 'provider'])
    assert.equal(options[2].reason, appleAvailable ? undefined : 'needsApple')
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
  for (const last of ['rules', 'polished', 'unchanged', 'failed', 'timeout', 'manual', undefined]) assert.ok(snapshot({ ...saved, last }))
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

import assert from 'node:assert/strict'
import { test } from 'node:test'
import os from 'node:os'
import { Context } from '@deepseek-ai/cordis'
import type { ConnectionFetchRoute } from '@deepseek-ai/dsh-client-connection'
import * as plugin from '../index.js'
import { buildInstructions, frameTranscript, polishExample } from '../lib/polish.js'
import { defaults, readChoice } from '../lib/preferences.js'
import { DEFAULT_PIPELINE } from '../lib/pipeline.js'

const original = '  然后，然后先别提交，等我确认。\n'
const manual = { ...defaults, mode: 'manual', provider: 'chosen', model: 'editor' }

test('stored preferences require format 2 and a valid plan', () => {
  const plan = { revision: 5, preferences: { ...manual, target: 'apple', terms: true } }
  assert.deepEqual(readChoice({ format: 2, ...plan }), plan)
  for (const invalid of [plan, { format: 1, ...plan }, { format: 2, ...plan, revision: -1 }]) {
    assert.throws(() => readChoice(invalid), /Invalid dictation settings/)
  }
})

test('format 2 defaults missing example permission to off and rejects malformed values', () => {
  const old = { mode: 'manual', provider: 'chosen', model: 'editor', target: 'provider', terms: true, timeoutMs: 3000 }
  for (const preferences of [old, { ...old, pipeline: DEFAULT_PIPELINE }]) {
    const row = { format: 2, revision: 6, preferences }
    assert.deepEqual(readChoice(row), {
      revision: 6,
      preferences: { ...preferences, useExamples: false, smartOmitPeriod: false, sentenceSeparator: 'inline', chunkModel: false },
    })
    assert.ok(!Object.hasOwn(preferences, 'useExamples'))
    for (const patch of [{ useExamples: null }, { useExamples: 'true' }, { useExamples: 1 }, { examples: true }]) {
      assert.throws(() => readChoice({ ...row, preferences: { ...preferences, ...patch } }), /Invalid dictation settings/)
    }
  }
})

test('provider consent covers only the selected references, destination and trigger', async t => {
  t.mock.method(os, 'platform', () => 'linux')
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  const { useExamples, ...old } = manual
  assert.equal(useExamples, false)
  const original = { format: 2, revision: 1, preferences: { ...old, terms: true } }
  let saved: unknown = original
  ctx.provide('storageDomain', { async open() {
    return { table: () => ({ get: () => saved, put: async (_, value) => { saved = value } }), close() {} }
  } })
  let route!: ConnectionFetchRoute
  ctx.provide('connection', { fetch: { register(entry: ConnectionFetchRoute) {
    if (entry.path.endsWith('/settings')) route = entry
    return () => {}
  } } })
  ctx.provide('llm', {
    listProviders: () => [{ id: 'chosen', name: 'Chosen' }, { id: 'other', name: 'Other' }],
    listModels: async provider => ['editor', 'new'].map(id => ({ provider, id, name: id })),
  })
  await ctx.plugin(plugin)
  async function settings(body?: object, status = 200) {
    const before = saved
    const response = await route.fetch(new Request(`http://localhost${route.path}`, body && {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    }))
    assert.equal(response.status, status)
    if (!body || !response.ok) assert.equal(saved, before)
    if (response.ok) return response.json()
  }
  assert.deepEqual((await settings()).preferences, { ...manual, terms: true })
  const both = { ...manual, terms: true, useExamples: true }
  const request = { revision: 1, preferences: both, consent: 'transcript', termsConsent: true }
  for (const examplesConsent of [undefined, false, 'true', 1]) await settings({ ...request, examplesConsent }, 400)
  await settings({ ...request, termsConsent: false, examplesConsent: true }, 400)
  await settings({ ...request, consent: undefined, examplesConsent: true }, 400)
  assert.deepEqual((await settings({ ...request, examplesConsent: true })).preferences, both)
  assert.deepEqual(saved, { format: 2, revision: 2, preferences: both })
  const examples = { ...manual, useExamples: true }
  await settings({ revision: 2, preferences: examples })
  for (const patch of [{ mode: 'auto' }, { provider: 'other' }, { model: 'new' }]) {
    await settings({ revision: 3, preferences: { ...examples, ...patch }, consent: 'transcript' }, 400)
  }
  await settings({ revision: 3, preferences: { ...examples, mode: 'raw' } }, 400)
  await settings({ revision: 3, preferences: { ...examples, mode: 'auto' }, consent: 'transcript', examplesConsent: true })
  assert.deepEqual((await settings({ revision: 4, preferences: old })).preferences, manual)
  await settings({ revision: 5, preferences: examples, consent: 'transcript' }, 400)
  assert.deepEqual((await settings({ revision: 5, preferences: examples, consent: 'transcript', examplesConsent: true })).preferences, examples)
})

test('instructions follow transcript script and contain no personal data', () => {
  assert.match(buildInstructions('然后，然后先别提交。'), /^只输出整理后的完整口述草稿/)
  assert.match(buildInstructions('这个 PR 先别 merge'), /^只输出整理后的完整口述草稿/)
  assert.match(buildInstructions('um please hold off on merging this PR'), /^Output only the edited dictation transcript/)
  assert.doesNotMatch(buildInstructions('please hold off'), /Maya|JSON/)
  assert.match(buildInstructions('えっと、この PR はまだマージしないでください'), /^Output only the edited dictation transcript/)
})

test('macOS hosts expose fine-grained appleReason on /settings when Apple is unavailable', async t => {
  t.mock.method(os, 'platform', () => 'darwin')
  t.mock.method(os, 'release', () => '24.6.0')
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  const routes = new Map<string, ConnectionFetchRoute>()
  ctx.provide('storageDomain', { async open() {
    return { table: () => ({ get: () => undefined, put: async () => {} }), close() {} }
  } })
  ctx.provide('connection', { fetch: { register(route: ConnectionFetchRoute) {
    routes.set(route.path, route)
    return () => routes.delete(route.path)
  } } })
  const mounted = await ctx.plugin(plugin)
  const route = routes.get('/api/dictation-refine/settings')!
  const response = await route.fetch(new Request(`http://localhost${route.path}`))
  assert.equal(response.status, 200)
  const body = await response.json()
  assert.equal(body.macHost, true)
  assert.equal(body.appleAvailable, false)
  assert.equal(body.appleReason, 'unsupportedOS')
  await mounted.dispose()
})

test('trigger and glossary consent are enforced before dispatch, independently of speech', async t => {
  t.mock.method(os, 'platform', () => 'linux')
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  const routes = new Map<string, ConnectionFetchRoute>()
  let saved: unknown = { format: 2, revision: 6, preferences: { ...manual, mode: 'raw' } }
  ctx.provide('storageDomain', { async open(spec) {
    assert.equal(spec.name, 'dictation_refine')
    return { table: () => ({ get: () => spec.tables.choices.valueSchema.parse(saved),
      put: async (_, value) => { saved = spec.tables.choices.valueSchema.parse(value) } }), close() {} }
  } })
  ctx.provide('connection', { fetch: { register(route: ConnectionFetchRoute) {
    routes.set(route.path, route)
    return () => routes.delete(route.path)
  } } })
  const calls: any[] = []
  let reads = 0
  const key = 'miorin/glossary/resolve'
  const remove = ctx.on(key, async ({ sessionId, acronyms, references }) => {
    reads++
    assert.equal(sessionId, 'current')
    assert.equal(acronyms, true)
    return { acronyms: { entries: [], protectedRanges: () => [] }, references: references ? {
      match: text => text.includes('麦芽') ? [{ from: '麦芽', to: 'Maya', source: 'global' }] : [],
      vocabulary: [{ text: 'Atlas', source: 'workspace' }],
    } : undefined }
  })
  let reply = '然后先提交，等我确认。'
  ctx.provide('llm', {
    listProviders: () => [{ id: 'chosen', name: 'Chosen' }],
    listModels: async () => [{ provider: 'chosen', id: 'editor', name: 'Editor' }],
    prepareCall: async config => ({ config, async *stream(request) {
      calls.push(request)
      yield { type: 'text-delta', index: 0, text: reply }
      yield { type: 'finish', reason: { kind: 'stop' } }
    } }),
  })
  const mounted = await ctx.plugin(plugin)
  async function api(path: string, body?: unknown, status = 200) {
    const route = routes.get(`/api/dictation-refine/${path}`)!
    const response = await route.fetch(new Request(`http://localhost${route.path}`, body && {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    }))
    assert.equal(response.status, status)
    assert.equal(response.headers.get('cache-control'), 'no-store')
    if (response.ok) return response.json()
  }
  assert.deepEqual((await api('plan')).preferences, { ...manual, mode: 'raw' })
  const input = { revision: 6, text: original, sessionId: 'current', trigger: 'manual' }
  await api('polish', input, 409)
  await api('settings', { preferences: manual, revision: 6, consent: 'full-transcript' }, 400)
  await api('settings', { preferences: manual, revision: 6, consent: 'transcript' })
  await api('polish', input, 409)
  input.revision++
  await api('polish', { ...input, trigger: 'auto' }, 409)
  await api('polish', { ...input, text: ' ' }, 400)
  assert.equal(calls.length, 0)
  assert.equal((await api('polish', input)).items.length, 1)
  assert.equal(calls[0].messages.at(-1).content[0].text, frameTranscript(original).prompt)
  assert.equal(reads, 1)
  const next = { revision: 7, preferences: { ...manual, terms: true, mode: 'auto' }, consent: 'transcript' }
  await api('settings', next, 400)
  await api('settings', { ...next, termsConsent: true })
  input.revision++
  const result = await api('polish', { ...input, trigger: 'auto' })
  assert.equal(result.termCount, 1)
  assert.equal(calls[1].system, calls[0].system)
  assert.doesNotMatch(JSON.stringify(calls[1]), /Maya|麦芽|workspace|current/)
  const content = calls[1].messages.at(-1).content[0].text
  assert.match(content, /Atlas/)
  assert.ok(content.endsWith(frameTranscript(original).prompt))
  assert.equal(reads, 2)
  remove()
  const editor = { ...input, sessionId: '', workspaceId: 'workspace-a' }
  await api('polish', { ...editor, workspaceId: 42 }, 400)
  const started = Promise.withResolvers<AbortSignal>()
  const terms = Promise.withResolvers<undefined>()
  const release = ctx.on(key, async ({ sessionId, workspaceId }, signal) => {
    assert.equal(sessionId, '')
    assert.equal(workspaceId, editor.workspaceId)
    started.resolve(signal!)
    return terms.promise
  })
  const pending = api('polish', editor)
  const lookup = await started.promise
  await api('settings', { revision: 8, preferences: { ...next.preferences, timeoutMs: 1200 } })
  assert.ok(lookup.aborted)
  terms.resolve(undefined)
  assert.deepEqual(await pending, { status: 'cancelled', text: original, items: [], termCount: 0, exampleCount: 0 })
  assert.equal(calls.length, 2)
  release()
  input.revision++
  reply = '   '
  assert.deepEqual(await api('polish', input), { status: 'failed', text: original, items: [], termCount: 0, exampleCount: 0 })
  assert.doesNotMatch(calls[2].system, /Maya/)
  // Model refusal degrades gracefully to unchanged original instead of overwriting the user's draft.
  reply = '我没办法做这件事情。'
  assert.deepEqual(await api('polish', input), { status: 'unchanged', text: original, items: [], termCount: 0, exampleCount: 0 })
  // Same model id as a registered provider, but choosing it privately must never dispatch there.
  const local = { revision: 9, preferences: { ...manual, target: 'local', provider: '' } }
  const before = await api('settings')
  assert.deepEqual(before.localModels, [])
  await api('settings', local, 400)
  const offList = ctx.on('miorin/dictation-refine/local-instruct-models', async () => [{ id: 'editor', name: 'Offline' }])
  const offRun = ctx.on('miorin/dictation-refine/local-edit', async (id, text, instructions, prefixes, _signal, envelope) => {
    assert.equal(id, 'editor')
    assert.equal(text, original)
    assert.deepEqual(prefixes, [])
    assert.equal(instructions, calls[0].system)
    assert.deepEqual(envelope, { framedText: frameTranscript(original).prompt, example: polishExample(original) })
    return { text: '先别提交，等我确认。', prefixCount: 0 }
  })
  await api('settings', { ...local, preferences: { ...local.preferences, provider: 'chosen' } }, 400)
  await api('settings', { ...local, preferences: { ...local.preferences, model: 'missing' } }, 400)
  const savedLocal = await api('settings', local)
  assert.deepEqual(savedLocal.providers, before.providers)
  assert.deepEqual(savedLocal.preferences, local.preferences)
  input.revision++
  assert.equal((await api('polish', input)).text, '先别提交，等我确认。')
  offList()
  offRun()
  assert.deepEqual((await api('settings')).preferences, local.preferences)
  assert.deepEqual(await api('polish', input), { status: 'failed', text: original, items: [], termCount: 0, exampleCount: 0 })
  assert.equal(calls.length, 4)
  await api('settings', { revision: 10, preferences: manual }, 400)
  await api('settings', { revision: 10, preferences: manual, consent: 'transcript' })
  assert.deepEqual((await api('plan')).preferences, manual)
  await mounted.dispose()
  assert.equal(routes.size, 0)
})

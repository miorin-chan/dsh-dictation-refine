import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import os from 'node:os'
import { Context } from '@deepseek-ai/cordis'
import type { ConnectionFetchRoute } from '@deepseek-ai/dsh-client-connection'
import * as plugin from '../index.js'
import { LocalInstructModels } from '../lib/local-models.js'
import { buildInstructions, frameTranscript, polishExample } from '../lib/polish.js'
import { defaults, readChoice, type Preferences } from '../lib/preferences.js'
import { DEFAULT_MODEL_CONFIG, DEFAULT_PIPELINE, LIGHT_WHISPER_ID, type ModelConfig } from '../lib/pipeline.js'

const original = '  然后，然后先别提交，等我确认。\n'
const [acronyms, numerals, model] = DEFAULT_PIPELINE.nodes
const chosen = { ...DEFAULT_MODEL_CONFIG, target: 'provider' as const, provider: 'chosen', model: 'editor' }
const apple = { ...DEFAULT_MODEL_CONFIG, target: 'apple' as const }
const manualWith = (config: ModelConfig) => ({
  ...defaults, mode: 'manual' as const,
  pipeline: { version: 1 as const, nodes: [acronyms, numerals, { ...model, config }] },
})
const manual = manualWith(chosen)
const old = { mode: 'manual', provider: 'chosen', model: 'editor', target: 'provider', terms: true, timeoutMs: 3000 }
const legacyModel = { ...model, config: {} }

test('stored preferences require a known format and a valid plan for that format', () => {
  const plan = { revision: 5, preferences: manualWith({ ...apple, terms: true }) }
  assert.deepEqual(readChoice({ format: 3, ...plan }), plan)
  assert.deepEqual(readChoice({ format: 2, revision: 5, preferences: { ...old, target: 'apple' } }), plan)
  for (const invalid of [plan, { format: 1, ...plan }, { format: 3, ...plan, revision: -1 },
    { format: 3, revision: 5, preferences: old }, { format: 2, ...plan }]) {
    assert.throws(() => readChoice(invalid), /Invalid dictation settings/)
  }
})

test('format 2 defaults missing example permission to off and rejects malformed values', () => {
  const pipeline = { version: 1, nodes: [acronyms, numerals, legacyModel] }
  for (const preferences of [old, { ...old, pipeline }]) {
    const row = { format: 2, revision: 6, preferences }
    assert.deepEqual(readChoice(row), {
      revision: 6,
      preferences: manualWith({ ...chosen, terms: true }),
    })
    assert.ok(!Object.hasOwn(preferences, 'useExamples'))
    for (const patch of [{ useExamples: null }, { useExamples: 'true' }, { useExamples: 1 }, { examples: true }]) {
      assert.throws(() => readChoice({ ...row, preferences: { ...preferences, ...patch } }), /Invalid dictation settings/)
    }
  }
})

test('format 2 migrates local and primary steps in place without granting extra access to references', () => {
  const local = { id: 'before', morphismId: `local-${LIGHT_WHISPER_ID}`, enabled: true, config: {} }
  const inactive = { id: 'after', morphismId: 'local-raccoon-0.6b-v1.2', enabled: false, config: {} }
  const primary = { ...legacyModel, id: 'editor-1' }
  const preferences = {
    ...old, chunkModel: true, useExamples: true, sentenceSeparator: 'newline', smartOmitPeriod: true, timeoutMs: 8200,
    pipeline: { version: 1, nodes: [local, numerals, primary, inactive] },
  }
  const migrated = readChoice({ format: 2, revision: 7, preferences })
  const localConfig = { ...DEFAULT_MODEL_CONFIG, target: 'local', chunkModel: true }
  assert.deepEqual(migrated, {
    revision: 7,
    preferences: {
      mode: 'manual', sentenceSeparator: 'newline', smartOmitPeriod: true, timeoutMs: 8200,
      pipeline: { version: 1, nodes: [
        { ...model, id: 'before', config: { ...localConfig, model: LIGHT_WHISPER_ID } },
        numerals,
        { ...primary, config: { ...chosen, terms: true, useExamples: true, chunkModel: true } },
        { ...model, id: 'after', enabled: false, config: { ...localConfig, model: 'raccoon-0.6b-v1.2' } },
      ] },
    },
  })
  assert.deepEqual(readChoice({ format: 3, ...migrated }), migrated)
  // A legacy grant covered one primary step. A malformed record cannot multiply or redirect it.
  for (const nodes of [
    [primary, { ...primary, id: 'editor-2' }],
    [{ ...primary, config: chosen }],
    [{ ...local, morphismId: 'local-unknown' }, primary],
    [local, { ...primary, enabled: false }],
  ]) {
    const row = { format: 2, revision: 7, preferences: { ...preferences, pipeline: { version: 1, nodes } } }
    assert.throws(() => readChoice(row), /Invalid dictation settings/)
  }
})

test('readChoice migrates valid legacy sentence-chunks nodes and rejects malformed counterparts', () => {
  const base = { mode: 'auto', target: 'apple', provider: '', model: '', timeoutMs: 3000, terms: true }
  const llm = legacyModel
  const chunked = {
    ...defaults, mode: 'auto',
    pipeline: { version: 1, nodes: [acronyms, { ...model, config: { ...apple, terms: true, chunkModel: true } }] },
  }
  const chunks = (overrides: Record<string, unknown> = {}, config: Record<string, unknown> = {}) => ({
    id: 'chunks',
    morphismId: 'sentence-chunks',
    enabled: true,
    config: { trailingPunctuation: 'strip-period', mergeRepairs: true, minUnits: 8, maxUnits: 48, ...config },
    ...overrides,
  })

  assert.deepEqual(
    readChoice({ format: 2, revision: 9, preferences: { ...base, pipeline: { version: 1, nodes: [acronyms, chunks(), llm] } } }),
    { revision: 9, preferences: { ...chunked, smartOmitPeriod: true } },
  )

  // Pre-f0e41c0 config without trailingPunctuation defaults smartOmitPeriod off while keeping chunkModel.
  assert.deepEqual(
    readChoice({
      format: 2,
      revision: 10,
      preferences: {
        ...base,
        pipeline: {
          version: 1,
          nodes: [acronyms, { id: 'chunks', morphismId: 'sentence-chunks', enabled: true, config: { minUnits: 8, maxUnits: 48, mergeRepairs: true } }, llm],
        },
      },
    }).preferences,
    chunked,
  )

  // Disabled sentence-chunks extracts neither smartOmitPeriod nor chunkModel.
  const disabledResult = readChoice({
    format: 2,
    revision: 11,
    preferences: { ...base, pipeline: { version: 1, nodes: [acronyms, chunks({ enabled: false }), llm] } },
  }).preferences
  assert.equal(disabledResult.smartOmitPeriod, false)
  assert.equal(disabledResult.pipeline.nodes[1].config.chunkModel, false)

  // sentence-chunks placed after llm-polish enables smartOmitPeriod without chunkModel.
  const afterLlmResult = readChoice({
    format: 2,
    revision: 12,
    preferences: { ...base, pipeline: { version: 1, nodes: [acronyms, llm, chunks({}, { trailingPunctuation: 'strip-all' })] } },
  }).preferences
  assert.equal(afterLlmResult.smartOmitPeriod, true)
  assert.equal(afterLlmResult.pipeline.nodes[1].config.chunkModel, false)

  // Pure punctuation-trimming legacy record falls back to raw mode with smartOmitPeriod enabled.
  const disabledAcronyms = { ...acronyms, enabled: false }
  const disabledLlm = { ...llm, enabled: false }
  const purePunct = { ...base, mode: 'manual', terms: false }
  const purePunctResult = readChoice({
    format: 2,
    revision: 13,
    preferences: { ...purePunct, pipeline: { version: 1, nodes: [disabledAcronyms, chunks(), disabledLlm] } },
  }).preferences
  assert.equal(purePunctResult.mode, 'raw')
  assert.equal(purePunctResult.smartOmitPeriod, true)
  assert.deepEqual(purePunctResult.pipeline, { version: 1, nodes: [disabledAcronyms, { ...disabledLlm, config: apple }] })

  const rejected = [
    // Two sentence-chunks nodes
    { ...base, pipeline: { version: 1, nodes: [acronyms, chunks({ id: 'c1' }), chunks({ id: 'c2' }), llm] } },
    // Malformed sentence-chunks configs
    { ...base, pipeline: { version: 1, nodes: [acronyms, chunks({}, { trailingPunctuation: 'bogus' }), llm] } },
    { ...base, pipeline: { version: 1, nodes: [acronyms, chunks({}, { minUnits: 0 }), llm] } },
    { ...base, pipeline: { version: 1, nodes: [acronyms, chunks({}, { extra: true }), llm] } },
    // Extra node property on sentence-chunks
    { ...base, pipeline: { version: 1, nodes: [acronyms, chunks({ onError: 'skip' }), llm] } },
    // Hybrid record already containing new post-process field alongside legacy node
    { ...base, smartOmitPeriod: false, pipeline: { version: 1, nodes: [acronyms, chunks(), llm] } },
    // Inactive-rewrite record with no active punctuation rewrite
    { ...purePunct, pipeline: { version: 1, nodes: [disabledAcronyms, chunks({}, { trailingPunctuation: 'keep' }), disabledLlm] } },
    { ...purePunct, pipeline: { version: 1, nodes: [disabledAcronyms, chunks({ enabled: false }), disabledLlm] } },
  ]
  for (const preferences of rejected) {
    assert.throws(() => readChoice({ format: 2, revision: 14, preferences }), /Invalid dictation settings/)
  }
})

test('host opens persisted legacy sentence-chunks records without rewriting on read, and POST /settings rejects legacy nodes', async t => {
  t.mock.method(os, 'platform', () => 'linux')
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  const routes = new Map<string, ConnectionFetchRoute>()
  const legacyChunks = {
    id: 'chunks',
    morphismId: 'sentence-chunks',
    enabled: true,
    config: { trailingPunctuation: 'strip-period', mergeRepairs: true, minUnits: 8, maxUnits: 48 },
  }
  const initialSaved = {
    format: 2,
    revision: 4,
    preferences: {
      mode: 'manual',
      target: 'provider',
      provider: 'chosen',
      model: 'editor',
      timeoutMs: 3000,
      terms: false,
      pipeline: { version: 1, nodes: [acronyms, legacyChunks, legacyModel] },
    },
  }
  let saved: unknown = initialSaved
  let puts = 0
  ctx.provide('storageDomain', { async open(spec) {
    spec.tables.choices.valueSchema.parse(saved)
    return {
      table: () => ({
        get: () => saved,
        put: async (_, value) => { puts++; saved = spec.tables.choices.valueSchema.parse(value) },
      }),
      close() {},
    }
  } })
  ctx.provide('connection', { fetch: { register(route: ConnectionFetchRoute) {
    routes.set(route.path, route)
    return () => routes.delete(route.path)
  } } })
  ctx.provide('llm', {
    listProviders: () => [{ id: 'chosen', name: 'Chosen' }],
    listModels: async () => [{ provider: 'chosen', id: 'editor', name: 'Editor' }],
  })
  const mounted = ctx.plugin(plugin)
  await mounted
  const expectedPrefs = {
    ...manual,
    smartOmitPeriod: true,
    pipeline: { version: 1, nodes: [acronyms, { ...model, config: { ...chosen, chunkModel: true } }] },
  }
  for (const path of ['plan', 'settings']) {
    const route = routes.get(`/api/dictation-refine/${path}`)!
    const response = await route.fetch(new Request(`http://localhost${route.path}`))
    assert.equal(response.status, 200)
    const body = await response.json()
    assert.equal(body.revision, 4)
    assert.deepEqual(body.preferences, expectedPrefs)
  }
  assert.equal(puts, 0)
  assert.equal(saved, initialSaved)

  const settingsRoute = routes.get('/api/dictation-refine/settings')!
  for (const preferences of [initialSaved.preferences, old,
    { ...expectedPrefs, pipeline: { version: 1, nodes: [legacyChunks, ...expectedPrefs.pipeline.nodes] } }]) {
    const rejectedRes = await settingsRoute.fetch(new Request(`http://localhost${settingsRoute.path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ revision: 4, preferences }),
    }))
    assert.equal(rejectedRes.status, 400)
  }
  assert.equal(puts, 0)

  const updatedPrefs = { ...expectedPrefs, timeoutMs: 4000 }
  const okRes = await settingsRoute.fetch(new Request(`http://localhost${settingsRoute.path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ revision: 4, preferences: updatedPrefs }),
  }))
  assert.equal(okRes.status, 200)
  assert.equal(puts, 1)
  assert.deepEqual(saved, { format: 3, revision: 5, preferences: updatedPrefs })
  await mounted.dispose()
})

test('provider consent covers only the selected references, destination and trigger', async t => {
  t.mock.method(os, 'platform', () => 'linux')
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  let saved: unknown = { format: 2, revision: 1, preferences: old }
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
  assert.deepEqual((await settings()).preferences, manualWith({ ...chosen, terms: true }))
  const both = manualWith({ ...chosen, terms: true, useExamples: true })
  const request = { revision: 1, preferences: both, consent: 'transcript', termsConsent: true }
  for (const examplesConsent of [undefined, false, 'true', 1]) await settings({ ...request, examplesConsent }, 400)
  await settings({ ...request, termsConsent: false, examplesConsent: true }, 400)
  await settings({ ...request, consent: undefined, examplesConsent: true }, 400)
  assert.deepEqual((await settings({ ...request, examplesConsent: true })).preferences, both)
  assert.deepEqual(saved, { format: 3, revision: 2, preferences: both })
  const withExamples = { ...chosen, useExamples: true }
  const examples = manualWith(withExamples)
  await settings({ revision: 2, preferences: examples })
  for (const preferences of [{ ...examples, mode: 'auto' }, manualWith({ ...withExamples, provider: 'other' }),
    manualWith({ ...withExamples, model: 'new' })]) {
    await settings({ revision: 3, preferences, consent: 'transcript' }, 400)
  }
  await settings({ revision: 3, preferences: { ...examples, mode: 'auto' }, consent: 'transcript', examplesConsent: true })
  assert.deepEqual((await settings({ revision: 4, preferences: manual })).preferences, manual)
  await settings({ revision: 5, preferences: examples, consent: 'transcript' }, 400)
  assert.deepEqual((await settings({ revision: 5, preferences: examples, consent: 'transcript', examplesConsent: true })).preferences, examples)
  const raw = { ...examples, mode: 'raw' }
  assert.deepEqual((await settings({ revision: 6, preferences: raw })).preferences, raw)
  await settings({ revision: 7, preferences: examples }, 400)
  await settings({ revision: 7, preferences: examples, consent: 'transcript' }, 400)
  await settings({ revision: 7, preferences: examples, consent: 'transcript', examplesConsent: true })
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
  const mounted = ctx.plugin(plugin)
  await mounted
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
  const dataRoot = await mkdtemp(join(os.tmpdir(), 'dictation-consent-'))
  t.after(() => rm(dataRoot, { recursive: true, force: true }))
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  const routes = new Map<string, ConnectionFetchRoute>()
  let saved: unknown = { format: 3, revision: 6, preferences: { ...manual, mode: 'raw' } }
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
  const mounted = ctx.plugin(plugin, { dataRoot })
  await mounted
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
  const next = { revision: 7, preferences: { ...manualWith({ ...chosen, terms: true }), mode: 'auto' }, consent: 'transcript' }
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
  const localConfig = { ...DEFAULT_MODEL_CONFIG, target: 'local' as const, model: 'editor' }
  const local = { revision: 9, preferences: manualWith(localConfig) }
  const before = await api('settings')
  assert.equal(typeof before.localSupported, 'boolean')
  assert.deepEqual(before.localModels, [])
  await api('settings', local, 400)
  const listStub = t.mock.method(LocalInstructModels.prototype, 'list', async () => ({
    supported: true, engine: 'gguf' as const, engines: ['gguf' as const], runtime: 'ready' as const,
    idleTimeoutMs: 180_000, storedBytes: 0, models: [],
  }))
  const readyStub = t.mock.method(LocalInstructModels.prototype, 'readyModels', async () => [])
  const activeEmpty = await api('settings')
  assert.equal(activeEmpty.localSupported, true)
  assert.deepEqual(activeEmpty.localModels, [])
  listStub.mock.mockImplementation(async () => ({
    supported: true, engine: 'gguf' as const, engines: ['gguf' as const], runtime: 'ready' as const,
    idleTimeoutMs: 180_000, storedBytes: 1,
    models: [{ id: 'editor', name: 'Offline', engine: 'gguf' as const, profile: 'dictationPolish' as const, bytes: 1, phase: 'ready' as const, received: 1, removable: true, warm: false }],
  }))
  readyStub.mock.mockImplementation(async () => [{ id: 'editor', name: 'Offline' }])
  const activeReady = await api('settings')
  assert.equal(activeReady.localSupported, true)
  assert.deepEqual(activeReady.localModels, [{ id: 'editor', name: 'Offline' }])
  const editStub = t.mock.method(LocalInstructModels.prototype, 'edit', async (id, text, instructions, prefixes, _signal, envelope) => {
    assert.equal(id, 'editor')
    assert.equal(text, original)
    assert.deepEqual(prefixes, [])
    assert.equal(instructions, calls[0].system)
    assert.deepEqual(envelope, { framedText: frameTranscript(original).prompt, example: polishExample(original) })
    return { text: '先别提交，等我确认。', prefixCount: 0 }
  })
  await api('settings', { ...local, preferences: manualWith({ ...chosen, target: 'local' }) }, 400)
  await api('settings', { ...local, preferences: manualWith({ ...localConfig, model: 'missing' }) }, 400)
  const savedLocal = await api('settings', local)
  assert.deepEqual(savedLocal.providers, before.providers)
  assert.deepEqual(savedLocal.preferences, local.preferences)
  input.revision++
  assert.equal((await api('polish', input)).text, '先别提交，等我确认。')
  listStub.mock.restore()
  readyStub.mock.restore()
  editStub.mock.mockImplementation(async () => { throw new Error('Local model unavailable') })
  assert.deepEqual((await api('settings')).preferences, local.preferences)
  assert.deepEqual(await api('polish', input), { status: 'failed', text: original, items: [], termCount: 0, exampleCount: 0 })
  editStub.mock.restore()
  assert.equal(calls.length, 4)
  await api('settings', { revision: 10, preferences: manual }, 400)
  await api('settings', { revision: 10, preferences: manual, consent: 'transcript' })
  assert.deepEqual((await api('plan')).preferences, manual)
  await mounted.dispose()
  assert.equal(routes.size, 0)
})

test('only explicit desktop dictation can request corrections without a session or workspace', async t => {
  t.mock.method(os, 'platform', () => 'linux')
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  const routes = new Map<string, ConnectionFetchRoute>()
  const preferences: Preferences = manualWith({ ...chosen, terms: true, useExamples: true })
  const saved = { format: 3, revision: 1, preferences }
  ctx.provide('storageDomain', { async open() {
    return { table: () => ({ get: () => saved, put: async () => {} }), close() {} }
  } })
  ctx.provide('connection', { fetch: { register(route: ConnectionFetchRoute) {
    routes.set(route.path, route)
    return () => routes.delete(route.path)
  } } })
  const seen: object[] = []
  const event = 'miorin/glossary/resolve'
  const text = '打开米奥林。'
  const corrected = '打开Miorin。'
  const remove = ctx.on(event, async request => {
    seen.push(request)
    return {
      acronyms: { entries: [], protectedRanges: () => [] },
      // An unsolicited matcher must not run on selections or ordinary global requests.
      dictation: () => [{ start: 2, end: 5, from: '米奥林', to: 'Miorin' }],
    }
  })
  const sent: string[] = []
  ctx.provide('llm', {
    listProviders: () => [{ id: 'chosen', name: 'Chosen' }],
    listModels: async () => [{ provider: 'chosen', id: 'editor', name: 'Editor' }],
    prepareCall: async config => ({ config, async *stream(request) {
      sent.push(request.messages.at(-1)!.content[0].text)
      yield { type: 'text-delta', index: 0, text }
      yield { type: 'finish', reason: { kind: 'stop' } }
    } }),
  })
  await ctx.plugin(plugin)
  const route = routes.get('/api/dictation-refine/polish')!
  async function run(input: object, status = 200) {
    const response = await route.fetch(new Request(`http://localhost${route.path}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ revision: 1, trigger: 'manual', text, ...input }),
    }))
    assert.equal(response.status, status)
    if (response.ok) return response.json()
  }

  const desktop = { desktop: true }
  preferences.mode = 'raw'
  await run(desktop, 409)
  preferences.mode = 'manual'
  for (const invalid of [{ desktop: 'true' }, { desktop: null }, { ...desktop, sessionId: 's' },
    { ...desktop, workspaceId: 'a' }, { ...desktop, workspaceId: '' }, { ...desktop, selection: true, sessionId: 's' }]) {
    await run(invalid, 400)
  }
  assert.deepEqual(seen, [])
  assert.deepEqual(sent, [])

  const views = { sessionId: '', acronyms: true, references: true, examples: true }
  for (const input of [{}, { desktop: false }, { ...desktop, selection: true }]) {
    await run(input)
    assert.deepEqual(seen.splice(0), [{ ...views, workspaceId: undefined }])
    assert.deepEqual(sent.splice(0), [frameTranscript(text).prompt])
  }
  await run(desktop)
  assert.deepEqual(seen.splice(0), [{ ...views, desktop: true, dictation: true }])
  assert.deepEqual(sent.splice(0), [frameTranscript(corrected).prompt])
  preferences.dictationCorrections = false
  await run(desktop)
  assert.deepEqual(seen.splice(0), [{ ...views, workspaceId: undefined }])
  assert.deepEqual(sent.splice(0), [frameTranscript(text).prompt])

  preferences.mode = 'auto'
  delete preferences.dictationCorrections
  preferences.pipeline = { version: 1, nodes: [] }
  const spoken = { ...desktop, trigger: 'auto', sessionId: '' }
  assert.equal((await run(spoken)).text, corrected)
  assert.deepEqual(seen, [{
    sessionId: '', desktop: true, dictation: true, acronyms: false, references: false, examples: false,
  }])
  remove()
  assert.equal((await run(spoken)).status, 'unchanged')
  ctx.on(event, async () => ({}))
  assert.equal((await run(spoken)).status, 'unchanged')
  assert.deepEqual(sent, [])
})

test('wake endpoint triggers local prewarm only for auto local mode', async t => {
  t.mock.method(os, 'platform', () => 'linux')
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  const routes = new Map<string, ConnectionFetchRoute>()
  const local = manualWith({ ...DEFAULT_MODEL_CONFIG, target: 'local', model: 'raccoon-0.6b-v1.2' })
  let saved: unknown = { format: 3, revision: 1, preferences: local }
  ctx.provide('storageDomain', { async open(spec) {
    return { table: () => ({ get: () => spec.tables.choices.valueSchema.parse(saved), put: async () => {} }), close() {} }
  } })
  ctx.provide('connection', { fetch: { register(route: ConnectionFetchRoute) {
    routes.set(route.path, route)
    return () => routes.delete(route.path)
  } } })
  const woken: string[] = []
  t.mock.method(LocalInstructModels.prototype, 'wake', async (id: string) => {
    woken.push(id)
    return true
  })
  await ctx.plugin(plugin)
  const route = routes.get('/api/dictation-refine/local-models')!
  const wake = () => route.fetch(new Request(`http://localhost${route.path}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'wake' }),
  }))

  // Manual local mode and raw mode must not trigger wake.
  assert.equal((await wake()).status, 200)
  saved = { format: 3, revision: 2, preferences: { ...local, mode: 'raw' } }
  assert.equal((await wake()).status, 200)
  assert.deepEqual(woken, [])

  // Auto local mode wakes the configured model asynchronously.
  saved = { format: 3, revision: 3, preferences: { ...local, mode: 'auto' } }
  assert.equal((await wake()).status, 200)
  assert.deepEqual(woken, ['raccoon-0.6b-v1.2'])

  const nodes = [
    { ...local.pipeline.nodes[2], id: 'inactive', enabled: false },
    { ...model, id: 'itn', config: { ...DEFAULT_MODEL_CONFIG, target: 'local', model: LIGHT_WHISPER_ID } },
    { ...model, id: 'repeat', config: { ...DEFAULT_MODEL_CONFIG, target: 'local', model: LIGHT_WHISPER_ID } },
    local.pipeline.nodes[2],
    { ...model, id: 'third', config: { ...DEFAULT_MODEL_CONFIG, target: 'local', model: 'another' } },
  ]
  saved = { format: 3, revision: 4, preferences: { ...local, mode: 'auto', pipeline: { version: 1, nodes } } }
  assert.equal((await wake()).status, 200)
  assert.deepEqual(woken, ['raccoon-0.6b-v1.2', LIGHT_WHISPER_ID, 'raccoon-0.6b-v1.2'])
})

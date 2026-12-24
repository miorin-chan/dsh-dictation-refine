import assert from 'node:assert/strict'
import { test } from 'node:test'
import os from 'node:os'
import { Context } from '@deepseek-ai/cordis'
import type { ConnectionFetchRoute } from '@deepseek-ai/dsh-client-connection'
import { createPassageRefinement } from '@miorin/dsh-voice-dictation/refinement'
import * as plugin from '../index.js'
import { defaults, needsConsent, valid, type Preferences } from '../lib/preferences.js'
import { DEFAULT_PIPELINE, LLM_POLISH_ID, SENTENCE_CHUNKS_ID, SPACED_ACRONYMS_ID, modelIndex } from '../lib/pipeline.js'

const localOnlyPipeline = {
  version: 1 as const,
  nodes: [
    { id: 'acronyms', morphismId: SPACED_ACRONYMS_ID, enabled: true, config: {} },
    { id: 'llm', morphismId: LLM_POLISH_ID, enabled: false, config: {} },
  ],
}

const emptyActivePipeline = {
  version: 1 as const,
  nodes: [
    { id: 'acronyms', morphismId: SPACED_ACRONYMS_ID, enabled: false, config: {} },
    { id: 'llm', morphismId: LLM_POLISH_ID, enabled: false, config: {} },
  ],
}

test('preferences validation and consent rules support pure-local deterministic pipelines without model consent', () => {
  const localOnly: Preferences = { ...defaults, mode: 'auto', pipeline: localOnlyPipeline }
  assert.equal(valid(localOnly), true)
  assert.equal(needsConsent(defaults, localOnly), false)
  for (const config of [{ extraAcronyms: ['DSH'] }, { disabledAcronyms: ['API'] }, { preselect: false }, { catalogueRef: 'other' }]) {
    assert.equal(valid({ ...localOnly, pipeline: { version: 1, nodes: [{ ...localOnlyPipeline.nodes[0], config }] } }), false)
  }

  // References require an active LLM step; an all-disabled pipeline is rejected outside raw mode.
  assert.equal(valid({ ...localOnly, terms: true }), false)
  assert.equal(valid({ ...localOnly, useExamples: true }), false)
  assert.equal(valid({ ...defaults, useExamples: true }), false)
  assert.equal(valid({ ...defaults, mode: 'auto', pipeline: emptyActivePipeline }), false)
  assert.equal(valid({ ...defaults, mode: 'raw', pipeline: emptyActivePipeline }), true)

  // Enabling llm-polish on a DSH provider from pure-local mode requires explicit consent.
  const withLlm: Preferences = { ...defaults, mode: 'auto', target: 'provider', provider: 'p', model: 'm', pipeline: DEFAULT_PIPELINE }
  assert.equal(needsConsent(localOnly, withLlm), true)
  // Reordering or editing spaced-acronyms while keeping the same consented provider does NOT re-prompt consent.
  assert.equal(needsConsent(withLlm, { ...withLlm, pipeline: { version: 1, nodes: [...DEFAULT_PIPELINE.nodes].reverse() } }), false)
  assert.equal(modelIndex(withLlm), 1)
  assert.equal(modelIndex(localOnly), -1)
  assert.equal(modelIndex({ pipeline: { version: 1, nodes: [{ ...DEFAULT_PIPELINE.nodes[0], enabled: false }, DEFAULT_PIPELINE.nodes[1]] } }), 0)
  for (const change of [{ provider: 'p2' }, { model: 'm2' }, { terms: true }, { useExamples: true }]) {
    assert.equal(needsConsent(withLlm, { ...withLlm, ...change }), true)
  }
  for (const target of ['apple', 'local'] as const) {
    const prefs = { ...withLlm, target, provider: '', useExamples: true }
    assert.equal(valid(prefs), true)
    assert.equal(needsConsent(defaults, prefs), false)
    assert.equal(needsConsent(prefs, { ...withLlm, useExamples: true }), true)
  }
  assert.equal(needsConsent({ ...withLlm, mode: 'manual' }, withLlm), true)
  assert.equal(needsConsent(withLlm, { ...withLlm, mode: 'manual' }), false)
})

test('host runs spaced-acronyms locally before llm-polish, supports pure-local mode, and returns PipelineTrace', async t => {
  t.mock.method(os, 'platform', () => 'linux')
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  const routes = new Map<string, ConnectionFetchRoute>()
  let saved: unknown
  ctx.provide('storageDomain', {
    async open(spec) {
      return {
        table: () => ({
          get: () => saved === undefined ? undefined : spec.tables.choices.valueSchema.parse(saved),
          put: async (_k, v) => { saved = spec.tables.choices.valueSchema.parse(v) },
        }),
        close() {},
      }
    },
  })
  ctx.provide('connection', {
    fetch: {
      register(route: ConnectionFetchRoute) {
        routes.set(route.path, route)
        return () => routes.delete(route.path)
      },
    },
  })

  const llmInputs: string[] = []
  let respond = async (text: string) => text.replace(' API 设置', '接口配置').replace('别发', '发')
  ctx.provide('llm', {
    listProviders: () => [{ id: 'mock', name: 'Mock' }],
    listModels: async () => [{ provider: 'mock', id: 'm1', name: 'M1' }],
    prepareCall: async config => ({
      config,
      async *stream(request) {
        const text = request.messages[0].content[0].text
        llmInputs.push(text)
        yield { type: 'text-delta', index: 0, text: await respond(text) }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    }),
  })

  const mounted = await ctx.plugin(plugin)
  async function api(path: string, body?: unknown, status = 200, signal?: AbortSignal) {
    const route = routes.get(`/api/dictation-refine/${path}`)!
    const response = await route.fetch(new Request(`http://localhost${route.path}`, body && {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal,
    }))
    assert.equal(response.status, status)
    if (response.ok) return response.json()
  }

  // 1. Pure-local mode (only spaced-acronyms enabled, no provider/model/consent needed).
  const pureLocal = await api('settings', {
    revision: 0,
    preferences: { ...defaults, mode: 'auto', pipeline: localOnlyPipeline },
  })
  assert.equal(pureLocal.revision, 1)
  const localRes = await api('polish', {
    revision: 1, trigger: 'auto', sessionId: 's1', text: '检查 D S H 和 A P I 以及 I o T。',
  })
  assert.equal(localRes.status, 'polished')
  assert.equal(localRes.text, '检查 D S H 和 API 以及 IoT。')
  assert.equal(llmInputs.length, 0)
  assert.equal(localRes.trace.steps[0].morphismId, SPACED_ACRONYMS_ID)
  assert.equal(localRes.trace.steps[1].status, 'disabled')
  const request = { revision: 1, trigger: 'manual', sessionId: 's1', text: '打开 A P I。' }
  const reads: object[] = []
  const empty = ctx.on('miorin/glossary/resolve', async lookup => {
    reads.push(lookup)
    return { acronyms: { entries: [], protectedRanges: () => [] } }
  })
  const zero = { termCount: 0, exampleCount: 0 }
  assert.deepEqual(await api('polish', request), { status: 'unchanged', text: request.text, items: [], ...zero })
  assert.deepEqual(reads, [{ sessionId: 's1', workspaceId: undefined, acronyms: true, references: false, examples: false }])
  empty()
  const unavailable = ctx.on('miorin/glossary/resolve', async () => { throw new Error('changed') })
  assert.deepEqual(await api('polish', request), {
    status: 'unchanged', text: request.text, items: [], ...zero, skippedAcronyms: true,
  })
  unavailable()

  // 2. Full pipeline (spaced-acronyms -> llm-polish): LLM receives already-merged acronyms and trace records both steps + advisories.
  await api('settings', {
    revision: 1,
    consent: 'transcript',
    preferences: { ...defaults, mode: 'manual', target: 'provider', provider: 'mock', model: 'm1', pipeline: DEFAULT_PIPELINE },
  })
  const fullRes = await api('polish', {
    revision: 2, trigger: 'manual', sessionId: 's1', text: '打开 A P I 设置，别发。',
  })
  assert.equal(fullRes.status, 'polished')
  assert.deepEqual(llmInputs, ['打开 API 设置，别发。'])
  assert.equal(fullRes.text, '打开接口配置，发。')
  assert.equal(fullRes.items.length, 1)
  assert.equal(fullRes.trace.steps.length, 2)
  assert.equal(fullRes.trace.steps[0].after, '打开 API 设置，别发。')
  assert.equal(fullRes.trace.steps[1].after, '打开接口配置，发。')
  assert.ok(fullRes.trace.steps[1].patches.some((p: { meta?: { advisories?: unknown[] } }) => p.meta?.advisories?.length))

  const preferences = { ...defaults, mode: 'manual', provider: 'mock', model: 'm1', timeoutMs: 500 }
  const [local, model] = DEFAULT_PIPELINE.nodes
  for (const node of [local, model, { ...model, enabled: false }, { ...model, morphismId: 'unknown' },
    { ...model, timeoutMs: 400 }, { ...model, onError: 'continue' }, { ...local, execution: 'model' }]) {
    const nodes = [local, model, { ...node, id: 'other' }]
    await api('settings', { revision: 2, preferences: { ...preferences, pipeline: { version: 1, nodes } } }, 400)
  }
  for (const override of [{ timeoutMs: 100 }, { onError: 'continue' }, { execution: 'model' }, { config: { hidden: 1 } }]) {
    const nodes = [local, { ...model, ...override }]
    await api('settings', { revision: 2, preferences: { ...preferences, pipeline: { version: 1, nodes } } }, 400)
  }
  assert.equal((await api('plan')).revision, 2)
  assert.equal(llmInputs.length, 1)

  const searches: string[] = []
  const sample = '打开 API。'
  const glossary = ctx.on('miorin/glossary/resolve', async lookup => {
    reads.push(lookup)
    return {
      acronyms: { entries: [{ term: 'API', source: 'base' }], protectedRanges: () => [] },
      references: { match: () => [], vocabulary: [{ text: 'Atlas', source: 'workspace' }] },
      examples: { pinned: ['固定例句。'], search(text) { searches.push(text); return [sample] } },
    }
  })
  let revision = 2
  for (const nodes of [[local, model], [model, local]]) {
    const pipeline = { version: 1, nodes }
    const plan = await api('settings', { revision, preferences: { ...preferences, pipeline, useExamples: true },
      consent: 'transcript', examplesConsent: true })
    assert.deepEqual(plan.preferences.pipeline, pipeline)
    const input = { ...request, revision: ++revision }
    const expected = nodes[0] === model ? input.text : sample
    const before = llmInputs.length
    const prior = searches.length
    respond = async () => expected
    const polished = await api('polish', input)
    assert.equal(polished.text, sample)
    assert.equal(polished.termCount, 0)
    assert.equal(polished.exampleCount, 2)
    respond = async () => `${sample}\n固定例句。`
    assert.deepEqual(await api('polish', input), { status: 'failed', text: input.text, items: [], termCount: 0, exampleCount: 2 })
    respond = async () => { throw new Error('provider failed') }
    assert.deepEqual(await api('polish', input), { status: 'failed', text: input.text, items: [], ...zero })
    const stop = new AbortController()
    respond = async () => { stop.abort(); return 'late' }
    assert.deepEqual(await api('polish', input, 200, stop.signal), { status: 'cancelled', text: input.text, items: [], ...zero })
    respond = async () => new Promise<string>(resolve => setTimeout(resolve, 550, 'late'))
    assert.deepEqual(await api('polish', input), { status: 'timeout', text: input.text, items: [], ...zero })
    assert.deepEqual(searches.slice(prior), Array(5).fill(expected))
    assert.equal(llmInputs.length, before + 5)
    for (const message of llmInputs.slice(before)) {
      assert.ok(message.endsWith(`\n口述原文\n${expected}`))
      assert.deepEqual(JSON.parse(message.split('\n')[1]), { examples: ['固定例句。', sample] })
    }
  }

  const modelOnly = { version: 1, nodes: [model] }
  await api('settings', { revision, preferences: { ...preferences, pipeline: modelOnly } })
  reads.length = searches.length = 0
  respond = async text => text
  assert.equal((await api('polish', { ...request, revision: ++revision })).text, request.text)
  assert.deepEqual(reads, [])

  // A local model can choose a shorter prefix. Only that prefix contributes
  // to the counts and echo check, even when later candidates include examples.
  ctx.on('miorin/dictation-refine/local-instruct-models', async () => [{ id: 'private', name: 'Private' }])
  let prefixCount = 0
  const calls: string[][] = []
  ctx.on('miorin/dictation-refine/local-edit', async (_id, text, _prompt, prefixes) => {
    calls.push([...prefixes])
    return { text: `${text}\n${sample}`, prefixCount }
  })
  const providerCalls = llmInputs.length
  for (const terms of [false, true]) {
    const localPreferences = { ...preferences, provider: '', model: 'private', target: 'local', pipeline: modelOnly,
      terms, useExamples: true }
    await api('settings', { revision, preferences: localPreferences })
    const input = { ...request, revision: ++revision }
    const size = terms ? 3 : 2
    for (prefixCount = 0; prefixCount <= size + 1; prefixCount++) {
      const result = await api('polish', input)
      const prefixes = calls.at(-1)!
      assert.equal(prefixes.length, size)
      assert.deepEqual(JSON.parse(prefixes[0].split('\n')[1]), { examples: ['固定例句。'] })
      assert.deepEqual(JSON.parse(prefixes.at(-1)!.split('\n')[1]), {
        ...(terms && { vocabulary: ['Atlas'] }), examples: ['固定例句。', sample],
      })
      const valid = prefixCount <= size
      assert.equal(result.status, prefixCount < size ? 'polished' : 'failed')
      assert.equal(result.termCount, Number(valid && terms && prefixCount >= 2))
      assert.equal(result.exampleCount, !valid || !prefixCount ? 0 : prefixCount === size ? 2 : 1)
      assert.deepEqual(reads.at(-1), { sessionId: 's1', workspaceId: undefined, acronyms: false, references: terms, examples: true })
    }
  }
  assert.equal(calls.length, 9)
  assert.equal(reads.length, calls.length)
  assert.deepEqual(searches, Array(calls.length).fill(request.text))
  assert.equal(llmInputs.length, providerCalls)
  glossary()

  await mounted.dispose()
})

test('sentence-chunks step validates config, runs llm per chunk with shared timeout and deduped counts, and yields a valid trace', async t => {
  const chunkNode = (config: Record<string, unknown>, enabled = true) => ({
    id: 'chunks', morphismId: SENTENCE_CHUNKS_ID, enabled, config,
  })
  const basePrefs: Preferences = { ...defaults, mode: 'manual', provider: 'mock', model: 'm1', timeoutMs: 500 }

  assert.equal(valid({
    ...basePrefs,
    pipeline: { version: 1, nodes: [DEFAULT_PIPELINE.nodes[0], chunkNode({ minUnits: 6, maxUnits: 32, mergeRepairs: false, trailingPunctuation: 'strip-all' }), DEFAULT_PIPELINE.nodes[1]] },
  }), true)
  // Pure-local sentence-chunks with mechanical trailing-punctuation stripping requires no model consent.
  assert.equal(valid({
    ...defaults,
    mode: 'auto',
    pipeline: { version: 1, nodes: [chunkNode({ trailingPunctuation: 'strip-period' })] },
  }), true)
  // Reject invalid ranges, unknown enum values, unknown keys, and keep-only segment pipelines without an active rewrite.
  for (const bad of [{ minUnits: 0 }, { maxUnits: 2 }, { mergeRepairs: 'yes' }, { trailingPunctuation: 'unknown' }, { extra: 1 }]) {
    assert.equal(valid({ ...basePrefs, pipeline: { version: 1, nodes: [chunkNode(bad), DEFAULT_PIPELINE.nodes[1]] } }), false)
  }
  assert.equal(valid({
    ...basePrefs,
    pipeline: {
      version: 1,
      nodes: [
        { ...DEFAULT_PIPELINE.nodes[0], enabled: false },
        chunkNode({ minUnits: 8, maxUnits: 48, mergeRepairs: true, trailingPunctuation: 'keep' }),
        { ...DEFAULT_PIPELINE.nodes[1], enabled: false },
      ],
    },
  }), false)

  t.mock.method(os, 'platform', () => 'linux')
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  const routes = new Map<string, ConnectionFetchRoute>()
  let saved: unknown
  ctx.provide('storageDomain', {
    async open(spec) {
      return {
        table: () => ({
          get: () => saved === undefined ? undefined : spec.tables.choices.valueSchema.parse(saved),
          put: async (_k, v) => { saved = spec.tables.choices.valueSchema.parse(v) },
        }),
        close() {},
      }
    },
  })
  ctx.provide('connection', {
    fetch: {
      register(route: ConnectionFetchRoute) {
        routes.set(route.path, route)
        return () => routes.delete(route.path)
      },
    },
  })

  const llmInputs: string[] = []
  let respond = async (text: string) => `${text}\n`
  ctx.provide('llm', {
    listProviders: () => [{ id: 'mock', name: 'Mock' }],
    listModels: async () => [{ provider: 'mock', id: 'm1', name: 'M1' }],
    prepareCall: async config => ({
      config,
      async *stream(request) {
        const text = request.messages[0].content[0].text
        llmInputs.push(text)
        yield { type: 'text-delta', index: 0, text: await respond(text) }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    }),
  })
  ctx.on('miorin/glossary/resolve', async () => ({
    acronyms: { entries: [{ term: 'API', source: 'base' }], protectedRanges: () => [] },
    references: {
      match: text => text.includes('绘画') ? [{ from: '绘画', to: '会话', source: 'workspace' }] : [],
      vocabulary: [{ text: 'Atlas', source: 'workspace' }],
    },
    examples: { pinned: ['固定例句。'], search: () => [] },
  }))

  const mounted = await ctx.plugin(plugin)
  async function api(path: string, body?: unknown, status = 200) {
    const route = routes.get(`/api/dictation-refine/${path}`)!
    const response = await route.fetch(new Request(`http://localhost${route.path}`, body && {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    }))
    assert.equal(response.status, status)
    if (response.ok) return response.json()
  }

  const chunkedSpec = {
    version: 1 as const,
    nodes: [
      DEFAULT_PIPELINE.nodes[0],
      chunkNode({ minUnits: 8, maxUnits: 48, mergeRepairs: true }),
      DEFAULT_PIPELINE.nodes[1],
    ],
  }
  await api('settings', {
    revision: 0,
    consent: 'transcript',
    termsConsent: true,
    examplesConsent: true,
    preferences: { ...basePrefs, terms: true, useExamples: true, pipeline: chunkedSpec },
  })

  const input = '打开 A P I 的绘画设置。哦不对。先别发。 我们再核对当前绘画记录，先别发。'
  respond = async text => {
    const body = text.split('\n口述原文\n')[1] ?? text
    return `${body.replace('先别发', '先发').replace('绘画', '会话')}\n`
  }
  const result = await api('polish', { revision: 1, trigger: 'manual', sessionId: 's1', text: input })
  assert.equal(result.status, 'polished')
  assert.equal(llmInputs.length, 2)
  assert.ok(llmInputs[0].endsWith('\n口述原文\n打开 API 的绘画设置。哦不对。先别发。'))
  assert.ok(llmInputs[1].endsWith('\n口述原文\n我们再核对当前绘画记录，先别发。'))
  assert.equal(result.text, '打开 API 的会话设置。哦不对。先发。 我们再核对当前会话记录，先发。')
  // Deduplicated across chunks: 1 matched rule + 1 vocabulary word = 2 terms; 1 pinned example; repeated advisory quote collapsed.
  assert.equal(result.termCount, 2)
  assert.equal(result.exampleCount, 1)
  assert.deepEqual(result.items, [{ before: '先别发', after: '先发' }])
  assert.equal(result.trace.steps[1].morphismId, SENTENCE_CHUNKS_ID)
  assert.equal(result.trace.steps[1].status, 'unchanged')

  // Verify @miorin/dsh-voice-dictation accepts the trace without falling back.
  let draft = input
  const controller = createPassageRefinement(
    () => ({
      readDraft: () => ({ text: draft, revision: 1 }),
      replace(next) { draft = next; return { kind: 'applied', anchor: { draft, fragment: next, start: 0, end: next.length, revision: 1 } } },
    }),
    () => {},
  )
  controller.attach({
    original: input,
    showing: 'original',
    plan: {
      model: 'mock / m1',
      stepTitle: id => id === 'spaced-acronyms' ? 'Acronyms' : id === 'llm-polish' ? 'mock / m1' : 'Chunks',
      async refine() { return result },
    },
  }, { anchor: { draft: input, fragment: input, start: 0, end: input.length, revision: 1 } })
  await controller.apply()
  const diff = controller.read()?.diff
  assert.ok(diff?.some(seg => seg.kind === 'edit' && seg.steps && seg.steps.length >= 2))

  // Failure on chunk 2 (echoed reference) rolls back the entire passage.
  let callIndex = 0
  respond = async text => {
    const body = text.split('\n口述原文\n')[1] ?? text
    return ++callIndex === 2 ? `${body}\n固定例句。` : body.replace('先别发', '先发')
  }
  const echoed = await api('polish', { revision: 1, trigger: 'manual', sessionId: 's1', text: input })
  assert.equal(echoed.status, 'failed')
  assert.equal(echoed.text, input)

  // Shared timeoutMs budget aborts when cumulative chunk runtime exceeds 500ms.
  respond = async () => new Promise<string>(resolve => setTimeout(resolve, 320, '完成。'))
  const timedOut = await api('polish', { revision: 1, trigger: 'manual', sessionId: 's1', text: input })
  assert.equal(timedOut.status, 'timeout')
  assert.equal(timedOut.text, input)

  // Trailing punctuation preference strips only line-final periods mechanically without modifying LLM prompts.
  await api('settings', {
    revision: 1,
    preferences: {
      ...basePrefs,
      terms: true,
      useExamples: true,
      pipeline: {
        version: 1,
        nodes: [
          DEFAULT_PIPELINE.nodes[0],
          chunkNode({ minUnits: 8, maxUnits: 48, mergeRepairs: true, trailingPunctuation: 'strip-period' }),
          DEFAULT_PIPELINE.nodes[1],
        ],
      },
    },
  })
  llmInputs.length = 0
  respond = async text => {
    const body = text.split('\n口述原文\n')[1] ?? text
    const edited = body.replace('先别发', '先发').replace('绘画', '会话')
    return edited.endsWith('。') ? edited : `${edited}。`
  }
  const stripped = await api('polish', { revision: 2, trigger: 'manual', sessionId: 's1', text: input })
  assert.equal(stripped.status, 'polished')
  assert.equal(stripped.text, '打开 API 的会话设置。哦不对。先发。 我们再核对当前会话记录，先发')
  assert.equal(stripped.trace.steps[1].status, 'applied')
  assert.ok(stripped.trace.steps[2].patches.some((p: { meta?: { advisories?: unknown[] } }) => p.meta?.advisories?.length))
  assert.ok(llmInputs[0].endsWith('\n口述原文\n打开 API 的绘画设置。哦不对。先别发。'))
  assert.ok(llmInputs[1].endsWith('\n口述原文\n我们再核对当前绘画记录，先别发'))

  // Verify @miorin/dsh-voice-dictation accepts the stripped trace too.
  let strippedDraft = input
  const strippedController = createPassageRefinement(
    () => ({
      readDraft: () => ({ text: strippedDraft, revision: 1 }),
      replace(next) {
        strippedDraft = next
        return { kind: 'applied', anchor: { draft: strippedDraft, fragment: next, start: 0, end: next.length, revision: 1 } }
      },
    }),
    () => {},
  )
  strippedController.attach({
    original: input,
    showing: 'original',
    plan: {
      model: 'mock / m1',
      stepTitle: id => id === 'spaced-acronyms' ? 'Acronyms' : id === 'llm-polish' ? 'mock / m1' : 'Chunks',
      async refine() { return stripped },
    },
  }, { anchor: { draft: input, fragment: input, start: 0, end: input.length, revision: 1 } })
  await strippedController.apply()
  assert.ok(strippedController.read()?.diff?.some(seg => seg.kind === 'edit'))

  await mounted.dispose()
})

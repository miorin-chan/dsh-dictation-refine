import assert from 'node:assert/strict'
import { test } from 'node:test'
import os from 'node:os'
import { Context } from '@deepseek-ai/cordis'
import type { ConnectionFetchRoute } from '@deepseek-ai/dsh-client-connection'
import { createPassageRefinement } from '@miorin/dsh-voice-dictation/refinement'
import * as plugin from '../index.js'
import { LocalInstructModels } from '../lib/local-models.js'
import { LIGHT_WHISPER_PROMPT } from '../lib/local-edit.js'
import { frameTranscript } from '../lib/polish.js'
import { consentRequests, defaults, disclosures, displayNames, valid, type Preferences } from '../lib/preferences.js'
import { CHINESE_NUMERALS_ID, DEFAULT_MODEL_CONFIG, DEFAULT_PIPELINE, LIGHT_WHISPER_ID, LLM_POLISH_ID, SPACED_ACRONYMS_ID,
  createDictationRegistry, type ModelConfig, type PipelineNodeSpec } from '../lib/pipeline.js'

function extractTranscript(message: string): string {
  const match = /<transcript>\n([\s\S]*?)\n<\/transcript>/.exec(message)
  return match ? match[1] : message
}

const [acronyms, numbers, blank] = DEFAULT_PIPELINE.nodes
const pipelineOf = (...nodes: PipelineNodeSpec[]) => ({ version: 1 as const, nodes })
const localOnlyPipeline = pipelineOf(acronyms, { ...blank, enabled: false })
const provider = { ...DEFAULT_MODEL_CONFIG, provider: 'mock', model: 'm1' }
const modelStep = (config: ModelConfig, id = 'llm') => ({ id, morphismId: LLM_POLISH_ID, enabled: true, config })
const model = modelStep(provider)
const itn = modelStep({ ...DEFAULT_MODEL_CONFIG, target: 'local', model: LIGHT_WHISPER_ID }, 'itn')
const full = pipelineOf(acronyms, numbers, model)
const manual: Preferences = { ...defaults, mode: 'manual', pipeline: full }

test('a repeated type is valid, but duplicate node ids, hidden config and incomplete active models are not', () => {
  const validSteps = [acronyms, numbers, itn, model]
  for (const step of validSteps) {
    const repeated = { ...step, id: 'second' }
    assert.ok(valid({ ...manual, pipeline: pipelineOf(step, repeated, { ...step, id: 'third', enabled: false }) }))
    assert.ok(!valid({ ...manual, pipeline: pipelineOf(step, { ...step, enabled: false }) }))
  }
  for (const config of [{ extraAcronyms: ['DSH'] }, { disabledAcronyms: ['API'] }, { preselect: false }, { catalogueRef: 'other' }]) {
    assert.ok(!valid({ ...manual, pipeline: pipelineOf({ ...acronyms, config }) }))
  }
  for (const config of [{}, { ...itn.config, terms: true }, { ...itn.config, useExamples: true },
    { ...provider, target: 'local' }, { ...provider, target: 'apple' }, { ...provider, chunkModel: 1 },
    { ...provider, provider: ' bad' }, { ...provider, target: 'other' }, { ...provider, terms: null },
    { ...provider, model: '' }, { ...provider, model: 'bad\nname' }]) {
    assert.ok(!valid({ ...manual, pipeline: pipelineOf({ ...model, config }) }))
  }
  assert.ok(valid({ ...manual, pipeline: localOnlyPipeline }))
  assert.ok(!valid({ ...manual, pipeline: pipelineOf(blank) }))
  assert.ok(valid({ ...manual, pipeline: pipelineOf({ ...itn, enabled: false }) }))
  assert.ok(!valid({ ...manual, dictationCorrections: false, pipeline: pipelineOf() }))
  assert.ok(!valid({ ...manual, dictationCorrections: 'true' }))
  assert.ok(valid({ ...defaults, pipeline: pipelineOf() }))
  assert.ok(!valid({ ...manual, model: 'old' }))
})

test('disclosures follow enabled order and consent follows each model node across moves', () => {
  const other = modelStep({ ...provider, model: 'm2', terms: true }, 'second')
  const mixed = { ...manual, pipeline: pipelineOf(itn, model, other) }
  assert.deepEqual(consentRequests(defaults, mixed), [model, other])
  assert.deepEqual(consentRequests(manual, mixed), [other])
  assert.deepEqual(disclosures(mixed, other).details, ['beforeModel', 'termsHint'])
  const moved = { ...mixed, pipeline: pipelineOf({ ...itn, enabled: false }, other, model) }
  assert.deepEqual(disclosures(moved, other).details, ['modelFirst', 'termsHint'])
  assert.deepEqual(consentRequests(mixed, moved), [])
  const view = displayNames(mixed, createDictationRegistry(), 'Apple')
  assert.equal(view.model, 'Light Whisper ITN r2 → mock / m1 → mock / m2')
  assert.equal(view.stepTitle('step:second'), '3 · mock / m2')
  for (const change of [{ provider: 'p2' }, { model: 'm2' }, { terms: true }, { useExamples: true }]) {
    const replacement = modelStep({ ...provider, ...change })
    assert.deepEqual(consentRequests(mixed, { ...manual, pipeline: pipelineOf(replacement, other) }), [replacement])
  }
  const auto = { ...mixed, mode: 'auto' as const }
  assert.deepEqual(consentRequests(auto, mixed), [])
  assert.deepEqual(consentRequests(mixed, auto), [model, other])
})

test('personal corrections run only on dictation and survive failed or timed out models with a reversible trace', async t => {
  t.mock.method(os, 'platform', () => 'linux')
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  const routes = new Map<string, ConnectionFetchRoute>()
  const preferences: Preferences = { ...manual, mode: 'auto', timeoutMs: 500, pipeline: pipelineOf(acronyms, itn) }
  ctx.provide('storageDomain', { async open() {
    return { table: () => ({ get: key => key === 'automatic' ? { format: 3, preferences, revision: 1 } : undefined }), close() {} }
  } })
  ctx.provide('connection', { fetch: { register(route: ConnectionFetchRoute) {
    routes.set(route.path, route)
    return () => routes.delete(route.path)
  } } })
  const original = '🎤绘画和绘画 A P I'
  const corrected = '🎤会话和会话 A P I'
  const inputs: string[] = []
  ctx.on('miorin/glossary/resolve', async request => ({
    acronyms: { entries: [{ term: 'API', source: 'base' }], protectedRanges: () => [] },
    ...(request.dictation && { dictation: (text: string) => [...text.matchAll(/绘画/g)].map(({ index }) => ({
      start: index, end: index + 2, from: '绘画', to: '会话',
    })) }),
  }))
  let outcome: 'success' | 'fail' | 'timeout' = 'success'
  t.mock.method(LocalInstructModels.prototype, 'edit', async (_id, text, _prompt, prefixes) => {
    assert.deepEqual(prefixes, [])
    inputs.push(text)
    if (outcome === 'fail') throw new Error('offline')
    if (outcome === 'timeout') await new Promise(resolve => setTimeout(resolve, 560))
    return { text, prefixCount: 0 }
  })
  await ctx.plugin(plugin)
  async function run(selection = false) {
    const route = routes.get('/api/dictation-refine/polish')!
    const response = await route.fetch(new Request(`http://localhost${route.path}`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ revision: 1, text: original, sessionId: 's', trigger: selection ? 'manual' : 'auto', selection }),
    }))
    assert.equal(response.status, 200)
    return response.json()
  }
  const result = await run()
  assert.equal(result.text, '🎤会话和会话 API')
  assert.deepEqual(inputs, [result.text])
  assert.equal(result.trace.steps[0].patches.length, 2)
  assert.equal((await run(true)).text, '🎤绘画和绘画 API')
  preferences.dictationCorrections = false
  assert.equal((await run()).text, '🎤绘画和绘画 API')
  preferences.dictationCorrections = true
  for (outcome of ['fail', 'timeout'] as const) {
    const fallback = await run()
    assert.equal(fallback.status, 'polished')
    assert.equal(fallback.modelFallback, outcome === 'fail' ? 'failed' : 'timeout')
    assert.equal(fallback.text, corrected)
    assert.equal(fallback.trace.original, original)
    assert.equal(fallback.trace.output, corrected)
    assert.deepEqual(fallback.trace.steps.map(step => step.morphismId), ['dictation-corrections'])
  }
  preferences.pipeline = pipelineOf()
  assert.equal((await run()).text, corrected)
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

  const destinations: string[] = []
  const llmInputs: string[] = []
  let respond = async (text: string) => text.replace(' API 设置', '接口配置').replace('别发', '发')
  ctx.provide('llm', {
    listProviders: () => [{ id: 'mock', name: 'Mock' }],
    listModels: async () => ['m1', 'm2'].map(id => ({ provider: 'mock', id, name: id })),
    prepareCall: async config => ({
      config,
      async *stream(request) {
        const text = request.messages.at(-1)!.content[0].text
        destinations.push(config.model)
        llmInputs.push(text)
        yield { type: 'text-delta', index: 0, text: await respond(extractTranscript(text)) }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    }),
  })

  const mounted = ctx.plugin(plugin)
  await mounted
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
  assert.deepEqual(reads, [{ sessionId: 's1', workspaceId: undefined, dictation: true, acronyms: true, references: false, examples: false }])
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
    preferences: manual,
  })
  const fullRes = await api('polish', {
    revision: 2, trigger: 'manual', sessionId: 's1', text: '打开 A P I 设置，别发。',
  })
  assert.equal(fullRes.status, 'polished')
  assert.deepEqual(llmInputs.map(extractTranscript), ['打开 API 设置，别发。'])
  assert.equal(llmInputs[0], frameTranscript('打开 API 设置，别发。').prompt)
  assert.equal(fullRes.text, '打开接口配置，发。')
  assert.equal(fullRes.items.length, 1)
  assert.equal(fullRes.trace.steps.length, 3)
  assert.equal(fullRes.trace.steps[0].after, '打开 API 设置，别发。')
  assert.equal(fullRes.trace.steps[1].morphismId, CHINESE_NUMERALS_ID)
  assert.equal(fullRes.trace.steps[1].after, '打开 API 设置，别发。')
  assert.equal(fullRes.trace.steps[2].after, '打开接口配置，发。')
  assert.ok(fullRes.trace.steps[2].patches.some((p: { meta?: { advisories?: unknown[] } }) => p.meta?.advisories?.length))

  // Default 3-step pipeline converts Chinese numerals before llm-polish: filler cleanup preserves 90000 with zero warnings,
  // and self-corrections arrive pre-converted as Arabic digits so the model never performs arithmetic.
  respond = async text => text.replace('呃，', '')
  const numRes = await api('polish', {
    revision: 2, trigger: 'manual', sessionId: 's1', text: '呃，预算是九万。',
  })
  assert.equal(numRes.status, 'polished')
  assert.equal(numRes.text, '预算是90000。')
  assert.equal(numRes.trace.steps[1].after, '呃，预算是90000。')
  assert.equal(llmInputs.at(-1), frameTranscript('呃，预算是90000。').prompt)
  assert.equal(numRes.trace.steps[2].patches.some((p: { meta?: { advisories?: unknown[] } }) => p.meta?.advisories?.length), false)
  assert.deepEqual(numRes.items, [])
  respond = async text => text.replace('预算是90000，不对，是9000。', '预算是9000。')
  const repairRes = await api('polish', {
    revision: 2, trigger: 'manual', sessionId: 's1', text: '预算是九万，不对，是九千。',
  })
  assert.equal(repairRes.text, '预算是9000。')
  assert.equal(llmInputs.at(-1), frameTranscript('预算是90000，不对，是9000。').prompt)
  assert.ok(repairRes.trace.steps[2].patches.some((p: { meta?: { advisories?: unknown[] } }) => p.meta?.advisories?.length))
  respond = async text => text
  const mixedRes = await api('polish', {
    revision: 2, trigger: 'manual', sessionId: 's1', text: '把 Qwen3点5B 设成百分之0点05，我们3点15开会。',
  })
  assert.equal(mixedRes.status, 'polished')
  assert.equal(mixedRes.text, '把 Qwen3.5B 设成0.05%，我们3点15开会。')
  respond = async text => text.replace(' API 设置', '接口配置').replace('别发', '发')

  const preferences = { ...manual, timeoutMs: 500 }
  const [local, numerals] = DEFAULT_PIPELINE.nodes
  for (const node of [{ ...model, morphismId: 'unknown' },
    { ...model, timeoutMs: 400 }, { ...model, onError: 'continue' }, { ...local, execution: 'model' }]) {
    const nodes = [local, numerals, model, { ...node, id: 'other' }]
    await api('settings', { revision: 2, preferences: { ...preferences, pipeline: { version: 1, nodes } } }, 400)
  }
  for (const override of [{ timeoutMs: 100 }, { onError: 'continue' }, { execution: 'model' }, { config: { hidden: 1 } }]) {
    const nodes = [local, numerals, { ...model, ...override }]
    await api('settings', { revision: 2, preferences: { ...preferences, pipeline: { version: 1, nodes } } }, 400)
  }
  assert.equal((await api('plan')).revision, 2)
  assert.equal(llmInputs.length, 4)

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
    const pipeline = pipelineOf(...nodes.map(step => step === model ? modelStep({ ...provider, useExamples: true }) : step))
    const plan = await api('settings', { revision, preferences: { ...preferences, pipeline },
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
      assert.ok(message.includes('\n口述原文\n') && message.endsWith(frameTranscript(expected).prompt))
      assert.deepEqual(JSON.parse(message.split('\n')[1]), { examples: ['固定例句。', sample] })
    }
  }

  const modelOnly = { version: 1, nodes: [model] }
  await api('settings', { revision, preferences: { ...preferences, dictationCorrections: false, pipeline: modelOnly } })
  reads.length = searches.length = 0
  respond = async text => text
  assert.equal((await api('polish', { ...request, revision: ++revision })).text, request.text)
  assert.deepEqual(reads, [])

  // A local model can choose a shorter prefix. Only that prefix contributes
  // to the counts and echo check, even when later candidates include examples.
  const listStub = t.mock.method(LocalInstructModels.prototype, 'list', async () => ({
    supported: true,
    engine: 'gguf' as const,
    engines: ['gguf' as const],
    runtime: 'ready' as const,
    idleTimeoutMs: 180_000,
    storedBytes: 1,
    models: [{ id: 'private', name: 'Private', engine: 'gguf' as const, profile: 'dictationPolish' as const, bytes: 1, phase: 'ready' as const, received: 1, removable: true, warm: false }],
  }))
  const readyStub = t.mock.method(LocalInstructModels.prototype, 'readyModels', async () => [{ id: 'private', name: 'Private' }])
  let prefixCount = 0
  const calls: string[][] = []
  const editStub = t.mock.method(LocalInstructModels.prototype, 'edit', async (_id, text, _prompt, prefixes) => {
    calls.push([...prefixes])
    return { text: `${text}\n${sample}`, prefixCount }
  })
  const providerCalls = llmInputs.length
  for (const terms of [false, true]) {
    const localPreferences = { ...preferences, pipeline: pipelineOf(modelStep({ ...DEFAULT_MODEL_CONFIG,
      model: 'private', target: 'local', terms, useExamples: true })) }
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
      assert.deepEqual(reads.at(-1), { sessionId: 's1', workspaceId: undefined, dictation: true, acronyms: false, references: terms, examples: true })
    }
  }
  assert.equal(calls.length, 9)
  assert.equal(reads.length, calls.length)
  assert.deepEqual(searches, Array(calls.length).fill(request.text))
  assert.equal(llmInputs.length, providerCalls)

  // The same ITN can be selected on its own or run before a distinct local model.
  const privateStep = modelStep({ ...DEFAULT_MODEL_CONFIG, target: 'local', model: 'private', useExamples: true })
  const chain = { ...preferences, pipeline: pipelineOf(itn, privateStep) }
  await api('settings', { revision, preferences: chain }, 400)
  readyStub.mock.mockImplementation(async () => [{ id: 'private', name: 'Private' }, { id: LIGHT_WHISPER_ID, name: 'Light Whisper ITN r2' }])
  const text = '那个，明天七点四十五分开会。'
  const formatted = '那个，明天7:45开会。'
  const inputs: string[] = []
  let fail = false
  let expire: (() => void) | undefined
  editStub.mock.mockImplementation(async (id, input, prompt, prefixes, _signal, envelope) => {
    inputs.push(input)
    if (id === LIGHT_WHISPER_ID) {
      assert.equal(prompt, LIGHT_WHISPER_PROMPT)
      assert.deepEqual(prefixes, [])
      assert.equal(envelope, undefined)
      expire?.()
      return { text: formatted, prefixCount: 0 }
    }
    assert.equal(id, 'private')
    assert.ok(prefixes.length)
    if (fail) throw new Error('unavailable')
    return { text: input.replace('那个，', ''), prefixCount: 1 }
  })
  await api('settings', { revision, preferences: { ...chain, pipeline: pipelineOf(itn) } })
  const single = await api('polish', { ...request, revision: ++revision, text, selection: true })
  assert.equal(single.text, formatted)
  assert.equal(single.exampleCount, 0)
  await api('settings', { revision, preferences: chain })
  const joined = await api('polish', { ...request, revision: ++revision, text })
  assert.equal(joined.text, '明天7:45开会。')
  assert.equal(joined.exampleCount, 1)
  assert.deepEqual(inputs, [text, text, formatted])
  assert.deepEqual(joined.trace.steps.map(step => step.nodeId), ['itn', 'llm'])
  assert.ok(joined.trace.steps[0].patches.some(patch => patch.meta?.advisories?.length))
  fail = true
  assert.deepEqual(await api('polish', { ...request, revision, text }), { status: 'failed', text, items: [], ...zero })
  let elapsed = 0
  const expired = t.mock.method(Date, 'now', () => elapsed)
  expire = () => { elapsed += preferences.timeoutMs }
  inputs.length = 0
  assert.deepEqual(await api('polish', { ...request, revision, text }), { status: 'timeout', text, items: [], ...zero })
  assert.deepEqual(inputs, [text])
  expired.mock.restore()
  expire = undefined
  assert.equal(llmInputs.length, providerCalls)

  // A stored provider choice alone cannot dispatch. After consent it gets the preceding local output once.
  const offline = { ...preferences, pipeline: { version: 1, nodes: [itn, { ...model, enabled: false }] } }
  await api('settings', { revision, preferences: offline })
  assert.equal((await api('polish', { ...request, revision: ++revision, text })).text, formatted)
  assert.equal(llmInputs.length, providerCalls)
  const mixed = { ...preferences, pipeline: pipelineOf(itn, model) }
  await api('settings', { revision, preferences: mixed }, 400)
  await api('settings', { revision, preferences: mixed, consent: 'transcript' })
  respond = async input => input.replace('那个，', '')
  assert.equal((await api('polish', { ...request, revision: ++revision, text })).text, '明天7:45开会。')
  assert.deepEqual(llmInputs.slice(providerCalls).map(extractTranscript), [formatted])
  // Two identical offline passes execute independently, including after a no-op.
  const repeated = { ...preferences, pipeline: pipelineOf(itn, { ...itn, id: 'again' }) }
  await api('settings', { revision, preferences: repeated })
  inputs.length = 0
  await api('polish', { ...request, revision: ++revision, text: formatted })
  assert.deepEqual(inputs, [formatted, formatted])

  // A second model sees the first output, and only the node with permission gets personal data.
  const second = modelStep({ ...provider, model: 'm2', terms: true }, 'second')
  const series = { ...preferences, pipeline: pipelineOf(model, second, { ...model, id: 'again' }) }
  const changes = { revision, preferences: series, consent: 'transcript' }
  await api('settings', changes, 400)
  await api('settings', { ...changes, termsConsent: true, preferences: { ...series,
    pipeline: pipelineOf(model, modelStep({ ...second.config, model: 'unknown' }, 'second')) } }, 400)
  assert.equal((await api('plan')).revision, revision)
  await api('settings', { ...changes, termsConsent: true })
  respond = async input => input.replace('那个，', '')
  const serial = await api('polish', { ...request, revision: ++revision, text })
  assert.deepEqual(destinations.slice(-3), ['m1', 'm2', 'm1'])
  assert.deepEqual(llmInputs.slice(-3).map(extractTranscript), [text, text.slice(3), text.slice(3)])
  assert.deepEqual(llmInputs.slice(-3).map(input => input.includes('Atlas')), [false, true, false])
  assert.deepEqual(serial.trace.steps.map(step => step.nodeId), ['llm', 'second', 'again'])
  listStub.mock.restore()
  readyStub.mock.restore()
  editStub.mock.restore()
  glossary()

  await mounted.dispose()
})

test('chunkModel and smartOmitPeriod run bounded model chunks with shared timeout, deduped counts, and exact per-line period alignment', async t => {
  const basePrefs = (chunkModel: boolean): Preferences => ({ ...manual, timeoutMs: 500, smartOmitPeriod: true,
    pipeline: pipelineOf(acronyms, numbers, modelStep({ ...provider, terms: true, useExamples: true, chunkModel })) })
  for (const bad of [{ smartOmitPeriod: 'yes' }, { sentenceSeparator: 'tab' }, { chunkModel: true }, { extra: 1 }]) {
    assert.equal(valid({ ...basePrefs(true), ...bad }), false)
  }
  assert.deepEqual(consentRequests(basePrefs(false), { ...basePrefs(true), sentenceSeparator: 'newline' }), [])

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
        const text = request.messages.at(-1)!.content[0].text
        llmInputs.push(text)
        yield { type: 'text-delta', index: 0, text: await respond(extractTranscript(text)) }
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

  const mounted = ctx.plugin(plugin)
  await mounted
  async function api(path: string, body?: unknown, status = 200) {
    const route = routes.get(`/api/dictation-refine/${path}`)!
    const response = await route.fetch(new Request(`http://localhost${route.path}`, body && {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    }))
    assert.equal(response.status, status)
    if (response.ok) return response.json()
  }

  await api('settings', {
    revision: 0,
    consent: 'transcript',
    termsConsent: true,
    examplesConsent: true,
    preferences: basePrefs(true),
  })

  // Inline multi-sentence chunked input keeps ALL periods (including final) even with smartOmitPeriod: true.
  const input = '打开 A P I 的绘画设置。哦不对。先别发。 我们再核对当前绘画记录，先别发。'
  respond = async text => {
    return `${text.replace('先别发', '先发').replace('绘画', '会话')}\n`
  }
  const result = await api('polish', { revision: 1, trigger: 'manual', sessionId: 's1', text: input })
  assert.equal(result.status, 'polished')
  assert.equal(llmInputs.length, 2)
  assert.ok(llmInputs[0].includes('\n口述原文\n') && llmInputs[0].endsWith(frameTranscript('打开 API 的绘画设置。哦不对。先别发。').prompt))
  assert.ok(llmInputs[1].includes('\n口述原文\n') && llmInputs[1].endsWith(frameTranscript('我们再核对当前绘画记录，先别发。').prompt))
  assert.equal(result.text, '打开 API 的会话设置。哦不对。先发。 我们再核对当前会话记录，先发。')
  assert.equal(result.termCount, 2)
  assert.equal(result.exampleCount, 1)
  assert.deepEqual(result.items, [{ before: '先别发', after: '先发' }])
  assert.equal(result.trace.steps.length, 3)
  assert.equal(result.trace.steps[2].morphismId, LLM_POLISH_ID)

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
      stepTitle: id => id === 'spaced-acronyms' ? 'Acronyms' : 'mock / m1',
      async refine() { return result },
    },
  }, { anchor: { draft: input, fragment: input, start: 0, end: input.length, revision: 1 } })
  await controller.apply()
  const diff = controller.read()?.diff
  assert.ok(diff?.some(seg => seg.kind === 'edit'))

  // Single-sentence dictation collapsed from 2 sentences omits its trailing period under smartOmitPeriod: true.
  respond = async () => '改成周五。'
  const collapsed = await api('polish', { revision: 1, trigger: 'manual', sessionId: 's1', text: '周三取消。不对，周五。' })
  assert.equal(collapsed.status, 'polished')
  assert.equal(collapsed.text, '改成周五')

  // Newline-separated single-sentence lines omit periods on EVERY line when the model re-adds them.
  const twoLines = '第一句\n第二句'
  respond = async text => {
    const body = text.split('\n口述原文\n')[1] ?? text
    return `${body}。`
  }
  const strippedLines = await api('polish', { revision: 1, trigger: 'manual', sessionId: 's1', text: twoLines })
  assert.equal(strippedLines.status, 'unchanged')
  assert.equal(strippedLines.text, twoLines)

  // Overlong 1-sentence line split at commas keeps only the final chunk eligible for period omission.
  const overlongOneSentence = '首先我们要检查当前工作区里的所有配置文件，其次要确认每一个共享包的导出类型都没有泄漏节点环境，然后再跑一遍完整构建和单元测试，最后才能把改动提交到仓库'
  const overlongCalls = llmInputs.length
  respond = async text => {
    const body = text.split('\n口述原文\n')[1] ?? text
    return `${body}。`
  }
  const overlongRes = await api('polish', { revision: 1, trigger: 'manual', sessionId: 's1', text: overlongOneSentence })
  assert.ok(llmInputs.length - overlongCalls >= 2)
  assert.equal(overlongRes.text.endsWith('。'), false)

  // Selection polish ignores smartOmitPeriod on punctuated selections.
  await assert.doesNotReject(() => api('polish', { revision: 1, trigger: 'manual', sessionId: 's1', text: '保留句号。', selection: 'yes' }, 400))
  respond = async () => '改写句号。'
  const selRes = await api('polish', { revision: 1, trigger: 'manual', sessionId: 's1', text: '保留句号。', selection: true })
  assert.equal(selRes.status, 'polished')
  assert.equal(selRes.text, '改写句号。')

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

  // Per-chunk refusal degrades only the refused chunk while preserving edits on sibling chunks.
  let refusalIndex = 0
  respond = async () => ++refusalIndex === 2 ? '我没办法做这件事情。' : '先看一眼日志。'
  const partialRefusal = await api('polish', {
    revision: 1, trigger: 'manual', sessionId: 's1', text: '那个，先看一眼日志。 帮我把旧备份删掉。',
  })
  assert.equal(partialRefusal.status, 'polished')
  assert.equal(partialRefusal.text, '先看一眼日志。 帮我把旧备份删掉。')

  // Model refusal preserves upstream spaced-acronyms merges instead of overwriting the passage.
  await api('settings', {
    revision: 1,
    preferences: basePrefs(false),
  })
  respond = async () => '我没办法做这件事情。'
  const acronymRefusal = await api('polish', {
    revision: 2, trigger: 'manual', sessionId: 's1', text: '帮我把 A P I 的旧备份删掉',
  })
  assert.equal(acronymRefusal.status, 'polished')
  assert.equal(acronymRefusal.text, '帮我把 API 的旧备份删掉')

  await mounted.dispose()
})

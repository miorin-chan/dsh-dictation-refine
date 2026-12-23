import assert from 'node:assert/strict'
import { test } from 'node:test'
import os from 'node:os'
import { Context } from '@deepseek-ai/cordis'
import type { ConnectionFetchRoute } from '@deepseek-ai/dsh-client-connection'
import * as plugin from '../index.js'
import { defaults, needsConsent, valid, type Preferences } from '../lib/preferences.js'
import { DEFAULT_PIPELINE, LLM_POLISH_ID, SPACED_ACRONYMS_ID, modelIndex } from '../lib/pipeline.js'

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

  // Terms require an active LLM step; an all-disabled pipeline is rejected outside raw mode.
  assert.equal(valid({ ...localOnly, terms: true }), false)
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
  for (const change of [{ provider: 'p2' }, { model: 'm2' }, { terms: true }]) {
    assert.equal(needsConsent(withLlm, { ...withLlm, ...change }), true)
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
  const empty = ctx.on('miorin/glossary/resolve', async () => ({ acronyms: { entries: [], protectedRanges: () => [] } }))
  assert.deepEqual(await api('polish', request), { status: 'unchanged', text: request.text, items: [], termCount: 0 })
  empty()
  const unavailable = ctx.on('miorin/glossary/resolve', async () => { throw new Error('changed') })
  assert.deepEqual(await api('polish', request), {
    status: 'unchanged', text: request.text, items: [], termCount: 0, skippedAcronyms: true,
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

  let revision = 2
  for (const nodes of [[local, model], [model, local]]) {
    const pipeline = { version: 1, nodes }
    const plan = await api('settings', { revision, preferences: { ...preferences, pipeline } })
    assert.deepEqual(plan.preferences.pipeline, pipeline)
    const input = { ...request, revision: ++revision }
    const merged = '打开 API。'
    const expected = nodes[0] === model ? input.text : merged
    const before = llmInputs.length
    respond = async text => text
    assert.equal((await api('polish', input)).text, merged)
    respond = async () => { throw new Error('provider failed') }
    assert.deepEqual(await api('polish', input), { status: 'failed', text: input.text, items: [], termCount: 0 })
    const stop = new AbortController()
    respond = async () => { stop.abort(); return 'late' }
    assert.deepEqual(await api('polish', input, 200, stop.signal), { status: 'cancelled', text: input.text, items: [], termCount: 0 })
    respond = async () => new Promise<string>(resolve => setTimeout(resolve, 550, 'late'))
    assert.deepEqual(await api('polish', input), { status: 'timeout', text: input.text, items: [], termCount: 0 })
    assert.deepEqual(llmInputs.slice(before), Array(4).fill(expected))
  }

  const modelOnly = { version: 1, nodes: [model] }
  await api('settings', { revision, preferences: { ...preferences, pipeline: modelOnly } })
  let reads = 0
  ctx.on('miorin/glossary/resolve', async () => { reads++; return {} })
  respond = async text => text
  assert.equal((await api('polish', { ...request, revision: ++revision })).text, request.text)
  assert.equal(reads, 0)

  await mounted.dispose()
})

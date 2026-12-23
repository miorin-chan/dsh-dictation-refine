import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import * as refine from '../index.js'
import { DEFAULT_PIPELINE, type PipelineSpec } from '../lib/pipeline.js'

// Optional sibling checkout, never a runtime or package dependency.
const bundle = process.env.DICTATION_GLOSSARY_DIR
test('one real glossary and refinement host share only scoped matches and selected words', {
  skip: !bundle && 'Set DICTATION_GLOSSARY_DIR to the built Draft Glossary checkout',
}, async t => {
  const glossary = await import(pathToFileURL(resolve(bundle!, 'index.js')).href)
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  const spaces = ['a', 'b'].map(id => ({ id, title: id, path: `/${id}`, sessionIds: [`session-${id}`] }))
  ctx.provide('workspaceRegistry', { list: () => spaces, get: id => spaces.find(s => s.id === id) })
  ctx.provide('sessionPersistence', { stat: async () => undefined })
  const routes = new Map()
  ctx.provide('connection', { fetch: { register(route) {
    routes.set(route.path, route)
    return () => routes.delete(route.path)
  } } })
  const settings = { format: 2, revision: 1, preferences: { mode: 'manual', target: 'provider', provider: 'test',
    model: 'editor', terms: true, timeoutMs: 3000, pipeline: DEFAULT_PIPELINE as PipelineSpec } }
  let global
  const workspaces = new Map()
  ctx.provide('storageDomain', { async open(spec) {
    if (spec.name === 'dictation_refine') return { table: () => ({ get: () => settings }), close() {} }
    assert.equal(spec.name, 'qwen3_glossary')
    global ??= spec.global.initial
    return {
      global: { get: () => global, set: async value => { global = spec.global.schema.parse(value) } },
      table: () => ({ get: id => workspaces.get(id), put: async (id, value) => {
        workspaces.set(id, spec.tables.workspaces.valueSchema.parse(value))
      } }), close() {},
    }
  } })
  const sent: string[] = []
  let echo = false
  let reply = '测试结果。'
  ctx.provide('llm', {
    listProviders: () => [{ id: 'test', name: 'Test' }],
    listModels: async () => [{ provider: 'test', id: 'editor', name: 'Editor' }],
    prepareCall: async config => ({ config, async *stream(request) {
      assert.doesNotMatch(request.system, /Atlas|Maya|XYZ|project999|绘画|vocabulary/)
      const text = request.messages[0].content[0].text
      sent.push(text)
      yield { type: 'text-delta', index: 0, text: echo ? text : reply }
      yield { type: 'finish', reason: { kind: 'stop' } }
    } }),
  })
  const mounted = await ctx.plugin(glossary)
  await ctx.plugin(refine)
  async function call(path: string, body: object) {
    const response = await routes.get(path).fetch(new Request(`http://localhost${path}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    }))
    assert.equal(response.status, 200)
    return response.json()
  }
  async function save(workspaceId: string | null, rules: object[], selected: string[] = [], excluded: string[] = []) {
    const path = '/api/draft-glossary'
    const { version } = await call(path, { action: 'list', workspaceId })
    return call(path, { action: 'save', workspaceId, rules, version, selected, excluded })
  }
  async function edit(text: string, count: number, sessionId = 'session-a', workspaceId?: string) {
    const before = sent.length
    const result = await call('/api/dictation-refine/polish', { text, sessionId, workspaceId, trigger: 'manual', revision: 1 })
    assert.equal(sent.length, before + 1)
    assert.equal(result.termCount, count)
    assert.equal(result.status, echo ? 'failed' : 'polished')
    if (echo) assert.equal(result.text, text)
    const message = sent.at(-1)!
    assert.ok(message.endsWith(text))
    if (!count) assert.equal(message, text)
    else assert.ok(Buffer.byteLength(message) - Buffer.byteLength(text) <= 512)
    return message
  }
  const rules = (prefix: string) => Array.from({ length: 1000 }, (_, i) => ({ from: prefix + i, to: prefix.toUpperCase() + i }))
  const plain = '  等我确认再提交。\n'
  const empty = await edit(plain, 0)
  await save(null, rules('product'))
  await save('a', rules('project'))
  assert.equal(await edit(plain, 0), empty)
  assert.match(await edit('检查 project999 和 project999。', 1), /PROJECT999/)
  await save(null, [{ from: 'Maya', to: 'Maya' }, { from: '绘画', to: '会话' }], ['Maya'])
  await save('a', [{ from: 'Atlas', to: 'Atlas' }, { from: '绘画', to: '绘画' }], ['Atlas'], ['Maya'])
  const sample = '  看看绘画作品。\n'
  const a = await edit(sample, 1)
  assert.match(a, /Atlas/)
  assert.doesNotMatch(a, /Maya|会话/)
  assert.equal(await edit(sample, 1, '', 'a'), a)
  const b = await edit(sample, 2, 'session-b')
  assert.match(b, /Maya/)
  assert.match(b, /会话/)
  assert.doesNotMatch(b, /Atlas/)
  assert.equal(await edit(sample, 2, ''), b)
  await edit(sample, 0, 'session-a', 'b')
  await edit(sample, 0, '', 'missing')
  echo = true
  await edit(sample, 1)
  echo = false
  // Spaced acronyms from workspace glossary (DSH) and base catalogue (API) merge locally BEFORE LLM,
  // and never consume personal-reference prefix budget.
  await save('a', [{ from: 'DSH', to: 'DSH' }, { from: 'Atlas', to: 'Atlas' }], ['Atlas'])
  const beforeAcronym = sent.length
  const acronymResult = await call('/api/dictation-refine/polish', {
    text: '打开 D S H 的 A P I。', sessionId: 'session-a', trigger: 'manual', revision: 1,
  })
  assert.equal(sent.length, beforeAcronym + 1)
  assert.equal(acronymResult.status, 'polished')
  assert.equal(acronymResult.trace.steps[0].after, '打开 DSH 的 API。')
  assert.match(sent.at(-1)!, /打开 DSH 的 API。$/)
  assert.doesNotMatch(sent.at(-1)!, /D S H|A P I/)
  // Session B (without workspace A's DSH) merges public API only, never leaks workspace A's DSH.
  const bAcronym = await call('/api/dictation-refine/polish', {
    text: '打开 D S H 的 A P I。', sessionId: 'session-b', trigger: 'manual', revision: 1,
  })
  assert.equal(bAcronym.trace.steps[0].after, '打开 D S H 的 API。')
  const phrase = '打开 A P I 设置，查看 A P I。'
  async function review(workspaceId = 'a') {
    return call('/api/dictation-refine/polish', {
      text: phrase, sessionId: 'session-a', workspaceId, trigger: 'manual', revision: 1,
    })
  }
  await save(null, [])
  await save('a', [{ from: 'A P I 设置', to: '接口设置' }])
  const protectedPhrase = await review()
  assert.equal(protectedPhrase.trace.steps[0].after, '打开 A P I 设置，查看 API。')
  assert.equal(protectedPhrase.termCount, 1)
  assert.match(sent.at(-1)!, /接口设置/)
  for (const nodes of [DEFAULT_PIPELINE.nodes, [...DEFAULT_PIPELINE.nodes].reverse()]) {
    settings.preferences.pipeline = { version: 1, nodes }
    const first = sent.length
    echo = true
    assert.deepEqual(await review(), { status: 'failed', text: phrase, items: [], termCount: 1 })
    assert.equal(sent.length, first + 1)
    echo = false
    reply = `请先确认。${phrase}`
    const result = await review()
    const modelFirst = nodes[0].morphismId === 'llm-polish'
    assert.ok(sent.at(-1)!.endsWith(modelFirst ? phrase : '打开 A P I 设置，查看 API。'))
    assert.equal(result.text, modelFirst ? '请先确认。打开 A P I 设置，查看 API。' : reply)
  }
  settings.preferences.pipeline = DEFAULT_PIPELINE
  reply = '测试结果。'
  for (const to of ['A P I', null]) {
    await save('a', [{ from: 'A P I', to }])
    assert.equal((await review()).trace.steps[0].after, phrase)
  }
  const conflict = await review('b')
  assert.equal(conflict.skippedAcronyms, true)
  assert.equal(sent.at(-1), phrase)
  await mounted.dispose()
  await edit(sample, 0)
})

import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import * as refine from '../index.js'
import { createPassage } from '../lib/passage.js'
import { createDictationTracker } from '../lib/dictation-tracker.js'
import { DEFAULT_PIPELINE, type PipelineSpec } from '../lib/pipeline.js'
import { frameTranscript } from '../lib/polish.js'

// Optional sibling checkout, never a runtime or package dependency.
const bundle = process.env.DICTATION_GLOSSARY_DIR
test('one real glossary and refinement host share only scoped matches, selected words and requested examples', {
  skip: !bundle && 'Set DICTATION_GLOSSARY_DIR to the built Draft Glossary checkout',
}, async t => {
  const glossary = await import(pathToFileURL(resolve(bundle!, 'index.js')).href)
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  const spaces = ['a', 'b'].map(id => ({
    id, defaultEnvironmentId: `env-${id}`, title: id, path: `/${id}`, sessionIds: [`session-${id}`],
  }))
  ctx.provide('workspaceRegistry', {
    list: () => spaces,
    get: id => spaces.find(s => s.id === id),
    environments: {
      mainDirectory(envId: string) {
        const found = spaces.find(s => s.defaultEnvironmentId === envId)
        if (!found) throw new Error(`unknown environment: ${envId}`)
        return found.path
      },
    },
  })
  ctx.provide('sessionPersistence', { stat: async () => undefined })
  const tools = new Map()
  ctx.provide('tools', { register(tool) { tools.set(tool.name, tool); return () => tools.delete(tool.name) } })
  ctx.provide('sandboxPolicy', { resolve: () => ({ mode: 'danger-full-access' }) })
  const routes = new Map()
  ctx.provide('connection', { fetch: { register(route) {
    routes.set(route.path, route)
    return () => routes.delete(route.path)
  } } })
  const settings = { format: 2, revision: 1, preferences: { mode: 'manual', target: 'provider', provider: 'test',
    model: 'editor', terms: true, useExamples: false, timeoutMs: 3000, pipeline: DEFAULT_PIPELINE as PipelineSpec } }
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
      assert.doesNotMatch(request.system, /Atlas|Maya|XYZ|project999|绘画|vocabulary|examples|固定句/)
      const text = request.messages.at(-1)!.content[0].text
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
  async function saveExamples(workspaceId: string | null, examples: object[], excludedExamples: string[] = []) {
    const path = '/api/draft-glossary'
    const { version } = await call(path, { action: 'list', workspaceId })
    return call(path, { action: 'saveExamples', workspaceId, examples, version, excludedExamples })
  }
  async function edit(text: string, count: number, sessionId = 'session-a', workspaceId?: string, examples = 0) {
    const before = sent.length
    const result = await call('/api/dictation-refine/polish', { text, sessionId, workspaceId, trigger: 'manual', revision: 1 })
    assert.equal(sent.length, before + 1)
    assert.equal(result.termCount, count)
    assert.equal(result.exampleCount, examples)
    assert.equal(result.status, echo ? 'failed' : 'polished')
    if (echo) assert.equal(result.text, text)
    const message = sent.at(-1)!
    const framed = frameTranscript(text).prompt
    assert.ok(message.endsWith(framed))
    if (!count && !examples) assert.equal(message, framed)
    else assert.ok(Buffer.byteLength(message) - Buffer.byteLength(framed) <= 512)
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
  assert.ok(sent.at(-1)!.endsWith(frameTranscript('打开 DSH 的 API。').prompt))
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
    assert.deepEqual(await review(), { status: 'failed', text: phrase, items: [], termCount: 1, exampleCount: 0 })
    assert.equal(sent.length, first + 1)
    echo = false
    reply = `请先确认。${phrase}`
    const result = await review()
    const modelFirst = nodes[0].morphismId === 'llm-polish'
    assert.ok(sent.at(-1)!.endsWith(frameTranscript(modelFirst ? phrase : '打开 A P I 设置，查看 API。').prompt))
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
  assert.equal(sent.at(-1), frameTranscript(phrase).prompt)

  const pin = '工作区固定句。'
  const inherited = '全局固定句。'
  const dynamic = '把截图发到当前会话里。'
  const mixed = '把绘画作品发到当前绘画里。'
  await saveExamples(null, [{ text: inherited, pinned: true }])
  await saveExamples('a', [{ text: pin, pinned: true }, { text: dynamic }], [inherited])
  await save('a', [{ from: '绘画', to: '会话' }, { from: 'Atlas', to: 'Atlas' }], ['Atlas'])
  settings.preferences.pipeline = { version: 1, nodes: [DEFAULT_PIPELINE.nodes[1]] }
  for (const terms of [false, true]) {
    for (const useExamples of [false, true]) {
      Object.assign(settings.preferences, { terms, useExamples })
      const message = await edit(mixed, terms ? 2 : 0, 'session-a', 'a', useExamples ? 2 : 0)
      if (terms || useExamples) assert.deepEqual(JSON.parse(message.split('\n')[1]), {
        ...(terms && { matches: [['绘画', '会话']], vocabulary: ['Atlas'] }),
        ...(useExamples && { examples: [pin, dynamic] }),
      })
    }
  }
  settings.preferences.terms = false
  assert.deepEqual(JSON.parse((await edit(mixed, 0, 'session-b', 'b', 1)).split('\n')[1]), { examples: [inherited] })
  await edit(mixed, 0, 'session-a', 'b')
  await edit(mixed, 0, '', 'missing')

  // The selected range alone reaches the glossary search and model. The
  // surrounding draft would have selected the dynamic example by itself.
  Object.defineProperty(globalThis, 'document', { configurable: true, value: { baseURI: 'https://local/' } })
  t.after(() => Reflect.deleteProperty(globalThis, 'document'))
  t.mock.method(globalThis, 'fetch', (url: string | URL, init?: RequestInit) => {
    const resolved = new URL(String(url), 'https://local/')
    return routes.get(resolved.pathname).fetch(new Request(resolved, init))
  })
  const draft = { draft: mixed + '先别提交', draftRev: 1, phase: 'plain' as const, occurrences: [] }
  const controller = createPassage('session-a', {
    captureInsertion() { throw new Error('not recording') },
    insertText(text, { start, end }) {
      draft.draft = draft.draft.slice(0, start) + text + draft.draft.slice(end)
      draft.draftRev++
      return true
    },
  }, async () => ({ ok: false }), key => key, () => 'a')
  const ready = Promise.withResolvers<void>()
  const unsubscribe = controller.subscribe(() => { if (controller.read().action?.kind === 'selection') ready.resolve() })
  const before = sent.length
  controller.sync({ ...draft }, false)
  controller.select({ start: mixed.length, end: draft.draft.length, draftRev: draft.draftRev })
  await ready.promise
  unsubscribe()
  assert.equal(sent.length, before)
  reply = '请先别提交'
  await controller.apply()
  controller.sync({ ...draft }, false)
  assert.equal(draft.draft, mixed + reply)
  assert.equal(controller.read().action?.exampleCount, 1)
  assert.deepEqual(JSON.parse(sent.at(-1)!.split('\n')[1]), { examples: [pin] })
  assert.ok(sent.at(-1)!.includes('\n口述原文\n') && sent.at(-1)!.endsWith(frameTranscript('先别提交').prompt))
  controller.toggleEdit()
  controller.sync({ ...draft }, false)
  assert.equal(draft.draft, mixed + '先别提交')
  assert.equal(sent.length, before + 1)
  controller.clear()

  // Follow mixed evidence all the way through the registered tool to the next refinement request.
  const api = (body: object) => call('/api/draft-glossary', { workspaceId: 'a', ...body })
  const tool = async (action: string, args = {}) => JSON.parse(await tools.get('draft_glossary').execute(
    { scope: 'workspace', action, ...args }, { agent: { session: { id: 'session-a' } }, signal: t.signal }))
  const disabled = await api({ action: 'listCandidates' })
  assert.equal(disabled.enabled, false)
  await api({ action: 'reviewCandidates', version: disabled.version, enabled: true })
  const original = '把绘画作品发到当前绘画里。谢谢。稍后再看。'
  const polished = '把会话作品发到当前会话里。谢谢。稍后再看。'
  const restored = polished.replace('会话作品', '绘画作品')
  const final = restored.replace('当前', '这个')
  const tracker = createDictationTracker()
  tracker.insert(0, 0, polished, original, true)
  tracker.sync(polished)
  tracker.replace(0, polished.length, restored, 'toggle')
  tracker.sync(restored)
  tracker.sync(final)
  assert.deepEqual(await api({ action: 'collectCandidates', sessionId: 'session-a', candidates: tracker.finish(final) }), { accepted: 3 })
  const { version, candidates: [keep, discard, later] } = await tool('listCandidates')
  assert.deepEqual(keep, { id: keep.id, text: '把绘画作品发到这个会话里。', source: 'polished', edits: [[7, 9]], restored: [[1, 3]] })
  const query = '请整理绘画作品。'
  await edit(query, 0, 'session-a', 'a', 1)
  const reviewed = await tool('reviewCandidates', { version, accept: [keep.id], reject: [discard.id] })
  assert.equal(reviewed.remaining, 1)
  assert.deepEqual((await tool('listCandidates')).candidates, [later])
  const after = await edit(query, 0, 'session-a', 'a', 2)
  assert.deepEqual(JSON.parse(after.split('\n')[1]).examples, [pin, keep.text])
  await edit(query, 0, 'session-b', 'b', 1)
  await mounted.dispose()
  await edit(mixed, 0)
})

test('sessionless polish merges manually added workspace plans, skips unconditional vocabulary/pins, hot-reloads, and keeps sessions isolated', {
  skip: !bundle && 'Set DICTATION_GLOSSARY_DIR to the built Draft Glossary checkout',
}, async t => {
  const glossary = await import(pathToFileURL(resolve(bundle!, 'index.js')).href)
  const dirA = mkdtempSync(join(tmpdir(), 'refine-ws-a-'))
  const dirB = mkdtempSync(join(tmpdir(), 'refine-ws-b-'))
  t.after(() => {
    rmSync(dirA, { recursive: true, force: true })
    rmSync(dirB, { recursive: true, force: true })
  })
  const writePlan = (root: string, plan: unknown) => {
    const dir = join(root, '.dsh', 'glossary-extract')
    mkdirSync(dir, { recursive: true })
    const file = join(dir, 'plan.json')
    writeFileSync(file, JSON.stringify(plan, null, 2), 'utf8')
    return file
  }
  const planA = writePlan(dirA, {
    rules: [
      { from: 'FVTT', to: 'FVTT' },
      { from: '5e tools', to: '5etools' },
      { from: 'Truesight', to: 'Truesight', allowCollision: true },
    ],
    selected: ['FVTT', 'Truesight'],
    examples: [{ text: '在真实视觉里核对确定性对应。', pinned: true }],
  })
  writePlan(dirB, {
    rules: [
      { from: 'DSH', to: 'DSH' },
      { from: '边记', to: '边记部', evidence: 'user' },
    ],
    selected: ['DSH'],
    examples: [{ text: '打开边记部查看当前会话草稿。', pinned: true }],
  })

  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  const spaces = [{ id: 'a', defaultEnvironmentId: 'env-a', title: 'A', path: dirA, sessionIds: ['session-a'] }]
  ctx.provide('workspaceRegistry', {
    list: () => spaces,
    get: (id: string) => spaces.find(s => s.id === id),
    environments: {
      mainDirectory(envId: string) {
        const found = spaces.find(s => s.defaultEnvironmentId === envId)
        if (!found) throw new Error(`unknown env: ${envId}`)
        return found.path
      },
    },
  })
  ctx.provide('sessionPersistence', { stat: async () => undefined })
  ctx.provide('tools', { register: () => () => {} })
  ctx.provide('sandboxPolicy', { resolve: () => ({ mode: 'danger-full-access' }) })
  const routes = new Map()
  ctx.provide('connection', { fetch: { register(route) {
    routes.set(route.path, route)
    return () => routes.delete(route.path)
  } } })
  const settings = { format: 2, revision: 1, preferences: { mode: 'manual', target: 'provider', provider: 'test',
    model: 'editor', terms: true, useExamples: true, timeoutMs: 3000, pipeline: DEFAULT_PIPELINE as PipelineSpec } }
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
  ctx.provide('llm', {
    listProviders: () => [{ id: 'test', name: 'Test' }],
    listModels: async () => [{ provider: 'test', id: 'editor', name: 'Editor' }],
    prepareCall: async config => ({ config, async *stream(request) {
      const text = request.messages.at(-1)!.content[0].text
      sent.push(text)
      yield { type: 'text-delta', index: 0, text: '完成。' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    } }),
  })
  await ctx.plugin(glossary)
  await ctx.plugin(refine)

  async function call(path: string, body: object) {
    const response = await routes.get(path).fetch(new Request(`http://localhost${path}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    }))
    assert.equal(response.status, 200)
    return response.json()
  }

  const wsView = await call('/api/draft-glossary', { action: 'listWorkspaces' })
  await call('/api/draft-glossary', { action: 'saveWorkspaces', version: wsView.version, paths: [dirA, dirB] })
  assert.deepEqual(global.paths, [dirA, dirB])

  // Daily chat sends zero project vocabulary, aliases, or pinned examples.
  const daily = '明天早上九点半开会对齐这个季度的排期。'
  const dailyRes = await call('/api/dictation-refine/polish', { revision: 1, trigger: 'manual', text: daily })
  assert.equal(dailyRes.termCount, 0)
  assert.equal(dailyRes.exampleCount, 0)
  assert.equal(sent.at(-1), frameTranscript(daily).prompt)

  // Spoken text merges zero-collision spaced acronyms from both workspaces and attaches matched aliases/examples within 512B.
  const spoken = '看看 F V T T 和 D S H 的 5e tools，再在真实视觉里核对确定性对应。'
  const res = await call('/api/dictation-refine/polish', { revision: 1, trigger: 'manual', text: spoken })
  assert.ok(res.termCount >= 1)
  assert.ok(res.exampleCount >= 1)
  const msg = sent.at(-1)!
  assert.match(msg, /FVTT/)
  assert.match(msg, /DSH/)
  const refBlock = JSON.parse(msg.split('\n')[1])
  assert.ok(!('vocabulary' in refBlock))
  assert.deepEqual(refBlock.matches, [['5e tools', '5etools']])
  assert.deepEqual(refBlock.examples, ['在真实视觉里核对确定性对应。'])
  assert.ok(Buffer.byteLength(msg.split('\n').slice(0, 3).join('\n') + '\n') <= 512)

  // Hot-reload updated plan.json on disk.
  writePlan(dirA, {
    rules: [{ from: 'FVTT', to: 'FVTT' }, { from: '热词旧音', to: '热词新名', evidence: 'user' }],
    examples: [{ text: '确认热更新后的新例句已经生效。' }],
  })
  const future = new Date(Date.now() + 5000)
  utimesSync(planA, future, future)
  const hotRes = await call('/api/dictation-refine/polish', {
    revision: 1, trigger: 'manual', text: '测试一下热词旧音，确认热更新后的新例句已经生效。',
  })
  assert.equal(hotRes.termCount, 1)
  assert.equal(hotRes.exampleCount, 1)
  assert.deepEqual(JSON.parse(sent.at(-1)!.split('\n')[1]), {
    matches: [['热词旧音', '热词新名']],
    examples: ['确认热更新后的新例句已经生效。'],
  })

  // Bound session-a stays isolated from dirB.
  const boundRes = await call('/api/dictation-refine/polish', {
    revision: 1, trigger: 'manual', sessionId: 'session-a', workspaceId: 'a',
    text: '打开边记看看当前会话草稿。',
  })
  assert.equal(boundRes.termCount, 0)
  assert.equal(boundRes.exampleCount, 0)
})

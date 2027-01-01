import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import * as refine from '../index.js'
import { createPassage } from '../lib/passage.js'
import { DEFAULT_MODEL_CONFIG, DEFAULT_PIPELINE, type PipelineSpec } from '../lib/pipeline.js'
import { defaults } from '../lib/preferences.js'
import { frameTranscript } from '../lib/polish.js'

// Optional sibling checkout, never a runtime or package dependency.
const bundle = process.env.DICTATION_GLOSSARY_DIR

function writePlan(root: string, plan: unknown) {
  const dir = join(root, '.dsh', 'glossary-extract')
  mkdirSync(dir, { recursive: true })
  const file = join(dir, 'plan.json')
  writeFileSync(file, JSON.stringify(plan, null, 2), 'utf8')
  return file
}

test('plan-based glossary and refinement host share global active rules, prioritize current workspace, hot-reload, and isolate unlisted workspaces', {
  skip: !bundle && 'Set DICTATION_GLOSSARY_DIR to the built Draft Glossary checkout',
}, async t => {
  const glossary = await import(pathToFileURL(resolve(bundle!, 'index.js')).href)
  const dirA = realpathSync(mkdtempSync(join(tmpdir(), 'refine-ws-a-')))
  const dirB = realpathSync(mkdtempSync(join(tmpdir(), 'refine-ws-b-')))
  const dirUnlisted = mkdtempSync(join(tmpdir(), 'refine-ws-unlisted-'))
  t.after(() => {
    rmSync(dirA, { recursive: true, force: true })
    rmSync(dirB, { recursive: true, force: true })
    rmSync(dirUnlisted, { recursive: true, force: true })
  })

  const planA = writePlan(dirA, {
    rules: [
      { from: 'DSH', to: 'DSH' },
      { from: 'Atlas', to: 'Atlas', allowCollision: true },
      { from: '绘画', to: '会话', evidence: 'user' },
      { from: 'A P I 设置', to: '接口设置' },
      { from: 'ConflictWord', to: 'FromA' },
    ],
    selected: ['DSH', 'Atlas'],
    examples: [
      { text: '工作区固定句。', pinned: true },
      { text: '把截图发到当前会话里。' },
    ],
  })
  writePlan(dirB, {
    rules: [
      { from: 'FVTT', to: 'FVTT' },
      { from: '5e tools', to: '5etools' },
      { from: '五亿全书', to: '5e全书', evidence: 'user', dictation: true },
      { from: 'ConflictWord', to: 'FromB' },
    ],
    selected: ['FVTT'],
    examples: [
      { text: '在真实视觉里核对确定性对应。', pinned: true },
    ],
  })
  writePlan(dirUnlisted, {
    rules: [
      { from: 'SECRET', to: 'SECRET' },
      { from: '隐秘别名', to: '不应读取', evidence: 'user' },
    ],
    selected: ['SECRET'],
    examples: [{ text: '未启用目录里的秘密固定句。', pinned: true }],
  })

  let baseEnabled = true
  let paths = [dirA, dirB]

  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  const spaces = [
    { id: 'a', defaultEnvironmentId: 'env-a', title: 'A', path: dirA, sessionIds: ['session-a'] },
    { id: 'b', defaultEnvironmentId: 'env-b', title: 'B', path: dirB, sessionIds: ['session-b'] },
    { id: 'u', defaultEnvironmentId: 'env-u', title: 'U', path: dirUnlisted, sessionIds: ['session-u'] },
  ]
  ctx.provide('workspaceRegistry', {
    list: () => spaces,
    get: (id: string) => spaces.find(s => s.id === id),
    environments: {
      get(envId: string) {
        const ws = spaces.find(s => s.defaultEnvironmentId === envId)
        return ws && { resources: [{ kind: 'dir', path: ws.path }] }
      },
      mainDirectory(envId: string) {
        const found = spaces.find(s => s.defaultEnvironmentId === envId)
        if (!found) throw new Error(`unknown env: ${envId}`)
        return found.path
      },
    },
  })
  ctx.provide('sessionPersistence', { stat: async () => undefined })
  const routes = new Map()
  ctx.provide('connection', { fetch: { register(route) {
    routes.set(route.path, route)
    return () => routes.delete(route.path)
  } } })
  const [acronyms, numerals, model] = DEFAULT_PIPELINE.nodes
  const config = { ...DEFAULT_MODEL_CONFIG, provider: 'test', model: 'editor', terms: true }
  const polish = { ...model, config }
  const pipeline: PipelineSpec = { version: 1, nodes: [acronyms, numerals, polish] }
  const settings = {
    format: 3,
    revision: 1,
    preferences: { ...defaults, mode: 'manual', pipeline },
  }
  ctx.provide('storageDomain', {
    async open(spec) {
      assert.equal(spec.name, 'dictation_refine')
      return { table: () => ({ get: () => settings }), close() {} }
    },
  })
  const sent: string[] = []
  let echo = false
  let reply = '测试结果。'
  ctx.provide('llm', {
    listProviders: () => [{ id: 'test', name: 'Test' }],
    listModels: async () => [{ provider: 'test', id: 'editor', name: 'Editor' }],
    prepareCall: async config => ({ config, async *stream(request) {
      assert.doesNotMatch(request.system, /Atlas|SECRET|不应读取|vocabulary|examples|固定句/)
      const text = request.messages.at(-1)!.content[0].text
      sent.push(text)
      yield { type: 'text-delta', index: 0, text: echo ? text : reply }
      yield { type: 'finish', reason: { kind: 'stop' } }
    } }),
  })

  let mounted = ctx.plugin(glossary, {
    baseEnabled,
    paths,
  })
  await mounted
  await ctx.plugin(refine)

  async function call(path: string, body: object) {
    const response = await routes.get(path).fetch(new Request(`http://localhost${path}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    }))
    assert.equal(response.status, 200)
    return response.json()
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

  // Session A: merges public API + A/B spaced acronyms, protects A P I 设置, activates A's selected vocabulary (including Atlas).
  const acronymResult = await call('/api/dictation-refine/polish', {
    text: '打开 D S H 和 F V T T 的 A P I。', sessionId: 'session-a', trigger: 'manual', revision: 1,
  })
  assert.equal(acronymResult.trace.steps[0].after, '打开 DSH 和 FVTT 的 API。')
  assert.ok(sent.at(-1)!.endsWith(frameTranscript('打开 DSH 和 FVTT 的 API。').prompt))

  const phrase = '打开 A P I 设置，查看 A P I。'
  const protectedPhrase = await call('/api/dictation-refine/polish', {
    text: phrase, sessionId: 'session-a', workspaceId: 'a', trigger: 'manual', revision: 1,
  })
  assert.equal(protectedPhrase.trace.steps[0].after, '打开 A P I 设置，查看 API。')
  assert.equal(protectedPhrase.termCount, 3)
  assert.match(sent.at(-1)!, /接口设置/)
  assert.match(sent.at(-1)!, /Atlas/)
  assert.match(sent.at(-1)!, /DSH/)

  // Pipeline reordering preserves deterministic merge on the post-model text.
  for (const nodes of [pipeline.nodes, [...pipeline.nodes].reverse()]) {
    settings.preferences.pipeline = { version: 1, nodes }
    echo = true
    const failRes = await call('/api/dictation-refine/polish', {
      text: phrase, sessionId: 'session-a', workspaceId: 'a', trigger: 'manual', revision: 1,
    })
    assert.equal(failRes.status, 'failed')
    assert.equal(failRes.text, phrase)
    echo = false
    reply = `请先确认。${phrase}`
    const okRes = await call('/api/dictation-refine/polish', {
      text: phrase, sessionId: 'session-a', workspaceId: 'a', trigger: 'manual', revision: 1,
    })
    const modelFirst = nodes[0].morphismId === 'llm-polish'
    assert.equal(okRes.text, modelFirst ? '请先确认。打开 A P I 设置，查看 API。' : reply)
  }
  settings.preferences.pipeline = pipeline
  reply = '测试结果。'

  // Unlisted workspace U receives global active rules (FVTT, 5e tools, dynamic examples) without A/B selected/pinned or its own secret plan.
  config.useExamples = true
  const msgU = await edit('检查 ConflictWord 和隐秘别名，看看 5e tools，在真实视觉里核对确定性对应。', 1, 'session-u', 'u', 1)
  const blockU = JSON.parse(msgU.split('\n')[1])
  assert.deepEqual(blockU, {
    matches: [['5e tools', '5etools']],
    examples: ['在真实视觉里核对确定性对应。'],
  })
  const dailySessionless = await edit('明天早上九点半开会对齐这个季度的排期。', 0, '', undefined, 0)
  assert.equal(dailySessionless, frameTranscript('明天早上九点半开会对齐这个季度的排期。').prompt)

  // Session A overrides ConflictWord and activates pinned example + Atlas vocabulary.
  const mixed = '把绘画作品发到当前绘画里，检查 ConflictWord。'
  const msgA = await edit(mixed, 4, 'session-a', 'a', 1)
  assert.deepEqual(JSON.parse(msgA.split('\n')[1]), {
    matches: [['绘画', '会话'], ['ConflictWord', 'FromA']],
    vocabulary: ['DSH', 'Atlas'],
    examples: ['工作区固定句。'],
  })

  // Mismatched workspaceId or unknown workspaceId falls back cleanly to empty references.
  const conflict = await call('/api/dictation-refine/polish', {
    text: phrase, sessionId: 'session-a', workspaceId: 'b', trigger: 'manual', revision: 1,
  })
  assert.equal(conflict.skippedAcronyms, true)
  assert.equal(sent.at(-1), frameTranscript(phrase).prompt)
  await edit(mixed, 0, '', 'missing', 0)

  // Selection-only refinement searches only the selected range.
  Object.defineProperty(globalThis, 'document', { configurable: true, value: { baseURI: 'https://local/' } })
  t.after(() => Reflect.deleteProperty(globalThis, 'document'))
  t.mock.method(globalThis, 'fetch', (url: string | URL, init?: RequestInit) => {
    const resolved = new URL(String(url), 'https://local/')
    return routes.get(resolved.pathname).fetch(new Request(resolved, init))
  })
  config.terms = false
  settings.preferences.pipeline = { version: 1, nodes: [polish] }
  const draft = { draft: '把截图发到当前绘画里。先别提交', draftRev: 1, phase: 'plain' as const, occurrences: [] }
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
  controller.sync({ ...draft }, false)
  controller.select({ start: draft.draft.indexOf('先别提交'), end: draft.draft.length, draftRev: draft.draftRev })
  await ready.promise
  unsubscribe()
  reply = '请先别提交'
  await controller.apply()
  controller.sync({ ...draft }, false)
  assert.equal(controller.read().action?.exampleCount, 1)
  assert.deepEqual(JSON.parse(sent.at(-1)!.split('\n')[1]), { examples: ['工作区固定句。'] })
  controller.clear()

  // Hot-reload updated plan.json on disk.
  config.terms = true
  writePlan(dirA, {
    rules: [
      { from: '热词旧音', to: '热词新名', evidence: 'user' },
      { from: '绘画', to: '会话', evidence: 'user', dictation: true },
    ],
    examples: [{ text: '确认热更新后的新例句已经生效。', pinned: true }],
  })
  const future = new Date(Date.now() + 5000)
  utimesSync(planA, future, future)
  const hotMsg = await edit('测试一下热词旧音。', 1, 'session-a', 'a', 1)
  assert.deepEqual(JSON.parse(hotMsg.split('\n')[1]), {
    matches: [['热词旧音', '热词新名']],
    examples: ['确认热更新后的新例句已经生效。'],
  })

  config.terms = false
  config.useExamples = false
  reply = '新的会话'
  const spoken = { text: '新的绘画', sessionId: 'session-a', trigger: 'manual', revision: 1 }
  const corrected = await call('/api/dictation-refine/polish', spoken)
  assert.equal(corrected.text, reply)
  assert.equal(corrected.trace.steps[0].morphismId, 'dictation-corrections')
  assert.equal(sent.at(-1), frameTranscript(reply).prompt)
  reply = spoken.text
  await call('/api/dictation-refine/polish', { ...spoken, selection: true })
  assert.equal(sent.at(-1), frameTranscript(spoken.text).prompt)

  // Disabling baseEnabled omits public base acronyms; removing glossary plugin drops all personal refs.
  await mounted.dispose()
  baseEnabled = false
  mounted = ctx.plugin(glossary, { baseEnabled, paths })
  await mounted
  settings.preferences.pipeline = pipeline
  const noBase = await call('/api/dictation-refine/polish', {
    text: '查看 A P I 和 F V T T。', sessionId: 'session-a', trigger: 'manual', revision: 1,
  })
  assert.equal(noBase.trace.steps[0].after, '查看 A P I 和 FVTT。')

  // Check the actual model input after migration, even with the original paths still inherited.
  await mounted.dispose()
  const sharing = {
    version: 1, external: [], pending: [], isolated: ['u'], grants: [
      { workspaceId: 'a', path: dirA, scope: 'local' },
      { workspaceId: 'b', path: dirB, scope: 'shared' },
    ],
  }
  mounted = ctx.plugin(glossary, { baseEnabled, paths, sharing })
  await mounted
  config.terms = true
  config.useExamples = true
  reply = '测试结果。'
  const probe = '热词旧音和 5e tools，在真实视觉里核对确定性对应。'
  const globalMessage = await edit(probe, 1, '', undefined, 1)
  assert.deepEqual(JSON.parse(globalMessage.split('\n')[1]), blockU)
  await edit(probe, 0, 'session-u', 'u')
  const own = await edit(probe, 2, 'session-a', 'a', 2)
  assert.match(own, /热词新名/)

  await mounted.dispose()
  await edit('测试一下热词旧音。', 0, 'session-a', 'a', 0)

  await t.test('desktop uses confirmed shared and external corrections independently of model references', async () => {
    const external = join(dirA, 'independent')
    writePlan(external, {
      rules: [
        { from: '米奥林', to: 'Miorin', evidence: 'user', dictation: true },
        { from: '美音铃', to: 'Miorin', evidence: 'user', dictation: true },
      ],
      examples: [{ text: '明天安排设备巡检。', pinned: true }],
    })
    const shared = { ...sharing, external: [external] }
    const text = '米奥林和五亿全书，绘画和美音铃。在真实视觉里核对确定性对应。'
    const expected = 'Miorin和5e全书，绘画和美音铃。在真实视觉里核对确定性对应。'
    const run = (scope: object) => call('/api/dictation-refine/polish', { revision: 1, trigger: 'manual', text, ...scope })
    const desktop = { desktop: true }
    settings.preferences.pipeline = { version: 1, nodes: [] }
    const before = sent.length
    const unconfirmed = ctx.plugin(glossary, { baseEnabled, sharing: shared })
    await unconfirmed
    assert.equal((await run(desktop)).text, text)
    await unconfirmed.dispose()
    await ctx.plugin(glossary, { baseEnabled, sharing: {
      ...shared, desktop: { enabled: true, exceptions: ['美音铃'] },
    } })
    const local = await run(desktop)
    assert.equal(local.text, expected)
    assert.equal(local.trace.original, text)
    assert.equal(local.trace.steps[0].patches.length, 2)
    assert.equal((await run({})).text, text)
    assert.equal((await run({ sessionId: 'session-a' })).text, text.replace('绘画', '会话'))
    assert.equal(sent.length, before)

    settings.preferences.pipeline = { version: 1, nodes: [polish] }
    reply = expected
    const framed = frameTranscript(expected).prompt
    for (const [terms, useExamples] of [[false, false], [false, true], [true, false], [true, true]]) {
      config.terms = terms
      config.useExamples = useExamples
      const index = sent.length
      const result = await run(desktop)
      assert.equal(sent.length, index + 1)
      assert.equal(result.termCount, terms ? 1 : 0)
      assert.equal(result.exampleCount, useExamples ? 1 : 0)
      assert.ok(sent[index].endsWith(framed))
      if (!terms && !useExamples) assert.equal(sent[index], framed)
      else assert.deepEqual(JSON.parse(sent[index].split('\n')[1]), {
        ...(terms && { matches: [['美音铃', 'Miorin']] }),
        ...(useExamples && { examples: ['在真实视觉里核对确定性对应。'] }),
      })
    }
  })
})

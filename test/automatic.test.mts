import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import os from 'node:os'
import { defaults } from '../lib/preferences.js'
import { modeOptions, snapshot } from '../lib/settings-state.js'
import { polish } from '../lib/polish.js'
import type { ConnectionFetchRoute } from '@deepseek-ai/dsh-client-connection'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import * as plugin from '../index.js'

const raw = '呃，我想，我想检查 D S H。'
const clean = '我想检查 DSH。'
const controller = new AbortController()
type Input = { action: string, enabled?: unknown }

// No speech provider, workspace registry, model files, or real user profile.
async function fixture(t: import('node:test').TestContext, legacy?: unknown, beforeSave?: () => Promise<void>) {
  const ctx = new Context()
  const records = new Map<string, unknown>()
  const routes = new Map<string, ConnectionFetchRoute>()
  const tools = new Map<string, ToolDefinition>()
  let reject = false, closed = 0, writes = 0
  const storage = {
    get(name: string) {
      assert.equal(name, 'qwen3_asr')
      return legacy === undefined ? undefined : { table: () => ({ get: () => ({ cleanup: legacy }) }) }
    },
    async open(spec: { name: string, tables: { choices: { valueSchema: { parse(value: unknown): unknown } } } }) {
      assert.equal(spec.name, 'dictation_refine')
      return {
        table: () => ({
          get: (key: string) => records.get(key),
          async put(key: string, value: unknown) {
            if (reject) throw new Error('disk full')
            writes++
            if (beforeSave) await beforeSave()
            records.set(key, spec.tables.choices.valueSchema.parse(value))
          },
        }),
        async close() { closed++ },
      }
    },
  }
  ctx.provide('connection', { fetch: { register(route: ConnectionFetchRoute) {
    routes.set(route.path, route)
    return () => { routes.delete(route.path) }
  } } })
  ctx.provide('tools', { register(tool: ToolDefinition) {
    tools.set(tool.name, tool)
    return () => { tools.delete(tool.name) }
  } })
  ctx.provide('sandboxPolicy', { resolve: ({ session }: { session: { mode: string } }) => ({ mode: session.mode }) })
  ctx.provide('storageDomain', storage)
  const start = () => ctx.plugin(plugin)
  const mounted = await start()
  t.after(() => ctx.fiber.dispose())
  const run = async (body?: Input, status = 200, content = 'application/json') => {
    const route = routes.get('/api/dictation-refine/automatic')!
    const response = await route.fetch(new Request('http://localhost' + route.path, body && {
      method: 'POST', headers: { 'Content-Type': content }, body: JSON.stringify(body),
    }))
    assert.equal(response.status, status)
    assert.equal(response.headers.get('cache-control'), 'no-store')
    return response.json()
  }
  const tool = async (input: Input, mode = 'workspace-write', signal = controller.signal) => {
    const exec = { signal, agent: { session: { mode } } }
    const result = await tools.get('dictation_cleanup')!.execute(input, exec as unknown as Parameters<ToolDefinition['execute']>[1])
    return JSON.parse(String(result))
  }
  return {
    ctx, run, tool, start, mounted, routes, tools, records,
    capture: () => ctx.bail('miorin/speech/transform'),
    writes: () => writes, closed: () => closed,
    legacy: (value: unknown) => { legacy = value },
    failWrites: () => { reject = true },
  }
}

test('automatic cleanup starts off, requires a boolean and shares a single setting with the owner UI', async t => {
  const f = await fixture(t)
  assert.deepEqual(await f.run(), { enabled: false })
  assert.equal(f.capture(), undefined)
  assert.equal(f.writes(), 0)
  for (const input of [{ action: 'set', enabled: 'yes' }, { action: 'set' }, { action: 'other' }]) {
    await f.run(input, 400)
    await assert.rejects(f.tool(input, 'danger-full-access'), TypeError)
  }
  const set = { action: 'set', enabled: true }
  await f.run(set, 415, 'text/plain')
  await assert.rejects(f.tool(set), /plugin page/)
  await assert.rejects(f.tool(set, 'danger-full-access', AbortSignal.abort()), { name: 'AbortError' })
  assert.equal(f.writes(), 0)
  assert.deepEqual(await f.tool(set, 'danger-full-access'), await f.run())
  assert.equal(f.capture()?.(raw), clean)
  const caution = '周三，不对，周五。先提交，不对，先别提交，等我确认。'
  assert.equal(f.capture()?.(caution), caution)
  assert.deepEqual(await f.run({ action: 'set', enabled: false }), { enabled: false })
  assert.deepEqual(await f.tool({ action: 'list' }), { enabled: false, mode: 'raw', rules: defaults(false).rules, asyncSupported: false })
  assert.equal(f.capture(), undefined)
})

test('legacy on and off values survive a late start and never override a later choice', async t => {
  for (const value of [false, true]) {
    const f = await fixture(t, 'invalid')
    assert.deepEqual(await f.run(), { enabled: false })
    assert.equal(f.writes(), 0)
    f.legacy(value)
    assert.equal(f.capture()?.(raw), value ? clean : undefined)
    assert.deepEqual(await f.run(), { enabled: value })
    assert.equal(f.writes(), 1)
    await f.run({ action: 'set', enabled: !value })
    await f.mounted.dispose()
    assert.equal(f.routes.size + f.tools.size, 0)
    assert.equal(f.closed(), 1)
    await f.start()
    assert.deepEqual(await f.run(), { enabled: !value })
    assert.equal(f.writes(), 2)
  }
})

test('a legacy preference discovered during the first explicit save cannot overwrite that save', async t => {
  const started = Promise.withResolvers<void>()
  const save = Promise.withResolvers<void>()
  const f = await fixture(t, undefined, async () => { started.resolve(); await save.promise })
  const first = f.run({ action: 'set', enabled: false })
  await started.promise
  f.legacy(true)
  f.capture()
  save.resolve()
  assert.deepEqual(await first, { enabled: false })
  assert.deepEqual(await f.run(), { enabled: false })
  assert.equal(f.writes(), 1)
  assert.equal(f.capture(), undefined)
})

test('failed settings writes keep prior behavior and disposal revokes an outstanding callback', async t => {
  const f = await fixture(t, true)
  assert.deepEqual(await f.run(), { enabled: true })
  const pending = f.capture()!
  assert.equal(pending(raw), clean)
  f.failWrites()
  await f.run({ action: 'set', enabled: false }, 503)
  assert.deepEqual(await f.run(), { enabled: true })
  await f.mounted.dispose()
  assert.equal(f.capture(), undefined)
  assert.equal(pending(raw), raw)
})

for (const platform of ['linux', 'win32', 'freebsd'] as const) {
  test(`Apple profiles use raw text on ${platform} without losing the saved Mac selection`, async t => {
    let host: NodeJS.Platform = platform
    t.mock.method(os, 'platform', () => host)
    t.mock.method(os, 'release', () => '24.0.0') // A Mac without Foundation Models on the return trip.
    const f = await fixture(t)
    f.ctx.on('miorin/speech/async', () => true)
    const settings = async (preferences?: unknown, status = 200) => {
      const route = f.routes.get('/api/dictation-refine/settings')!
      const response = await route.fetch(new Request('http://localhost' + route.path, preferences && {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ preferences, revision: 8 }),
      }))
      assert.equal(response.status, status)
      const value = await response.json()
      if (status === 200) assert.ok(snapshot(value))
      return value
    }
    for (const autoPolish of [true, false]) {
      const preferences = { ...defaults(true), mode: 'apple', autoPolish, provider: 'previous', model: 'edit', timeoutMs: 4700 }
      const record = { enabled: true, revision: 8, preferences }
      f.records.set('automatic', structuredClone(record))
      const state = await settings()
      assert.equal(state.macHost, false)
      assert.equal(state.appleAvailable, false)
      assert.equal(state.renewConsent, undefined)
      assert.equal(state.revision, 8)
      assert.deepEqual(state.preferences, { ...preferences, mode: 'raw' })
      assert.deepEqual(modeOptions(state).map(item => item.value), ['raw', 'rules', 'provider'])
      assert.deepEqual(await f.run(), { enabled: false })
      assert.equal(f.ctx.bail('miorin/speech/transform', t.signal), undefined)
      assert.deepEqual(await f.tool({ action: 'list' }), {
        enabled: false, mode: 'raw', rules: preferences.rules, asyncSupported: true,
      })
      assert.deepEqual(await settings({ ...preferences, autoPolish: false }, 400), { error: 'invalid' })
      assert.deepEqual(f.records.get('automatic'), record)
      assert.equal(f.writes(), 0)
    }
    await f.mounted.dispose()
    host = 'darwin'
    const mac = await f.start()
    const restored = await settings()
    assert.equal(restored.macHost, true)
    assert.equal(restored.appleAvailable, false)
    assert.equal(restored.preferences.mode, 'apple')
    assert.equal(restored.preferences.autoPolish, false)
    assert.equal(modeOptions(restored).find(item => item.value === 'apple')?.reason, 'needsApple')
    assert.equal(f.writes(), 0)
    await mac.dispose()
    host = platform
    await f.start()
    const updated = await settings({ ...restored.preferences, mode: 'rules' })
    assert.equal(updated.macHost, false)
    assert.equal(updated.preferences.mode, 'rules')
    assert.equal(updated.revision, 9)
    assert.equal(f.capture()?.(raw), clean)
    assert.equal(f.writes(), 1)
  })
}

test('a prior filtered-text grant cannot opt a profile into sending complete transcripts', async t => {
  t.mock.method(os, 'platform', () => 'linux')
  const f = await fixture(t)
  const preferences = { ...defaults(true), mode: 'provider', provider: 'local', model: 'edit' }
  f.records.set('automatic', { enabled: true, preferences, revision: 8 })
  f.ctx.on('miorin/speech/async', () => true)
  assert.equal(f.ctx.bail('miorin/speech/transform', t.signal), undefined)
  assert.deepEqual(await f.run(), { enabled: false })
  const route = f.routes.get('/api/dictation-refine/settings')!
  const response = await route.fetch(new Request('http://localhost' + route.path))
  const state = await response.json()
  assert.equal(state.renewConsent, true)
  assert.deepEqual(state.preferences, { ...preferences, mode: 'raw' })
  assert.equal(f.writes(), 0)
  await f.run({ action: 'set', enabled: true })
  assert.equal((await f.tool({ action: 'list' })).mode, 'rules')
})

test('the owner must confirm each new route and stale saves cannot re-enable a provider', async t => {
  t.mock.method(os, 'platform', () => 'linux')
  const f = await fixture(t, true)
  const settings = f.routes.get('/api/dictation-refine/settings')!
  const call = async (body?: unknown, status = 200) => {
    const response = await settings.fetch(new Request('http://localhost' + settings.path, body ? {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    } : undefined))
    assert.equal(response.status, status)
    return response.json()
  }
  assert.deepEqual((await call()).preferences, defaults(true))
  const preferences = { ...defaults(true), mode: 'provider', provider: 'local', model: 'edit' }
  const first = { preferences, revision: 0 }
  const confirmed = { ...first, consent: 'full-transcript' }
  await call(confirmed, 400)
  f.ctx.on('miorin/speech/async', () => true)
  const inputs: string[] = []
  f.ctx.provide('llm', {
    listProviders: () => [{ id: 'local', name: 'Local' }],
    listModels: async () => ['edit', 'other'].map(id => ({ provider: 'local', id, name: id })),
    async prepareCall(config: unknown) {
      return { config, async *stream(request: { messages: { content: { text: string }[] }[] }) {
        inputs.push(request.messages[0].content[0].text)
        const text = ['我想看看语音识别。', '然后先别提交，等我确认。'][inputs.length - 1] ?? '然后先提交，等我确认。'
        yield { type: 'text-delta', index: 0, text }
        yield { type: 'finish', reason: { kind: 'stop' } }
      } }
    },
  })
  await call(first, 400)
  await call({ ...first, consent: true }, 400)
  await call({ ...first, preferences: { ...preferences, mode: 'apple' } }, 400)
  await call({ ...first, preferences: { ...preferences, mode: 'rules', timeoutMs: 0 } }, 400)
  assert.equal((await call(confirmed)).revision, 1)
  await call(confirmed, 409)
  await call({ preferences: { ...preferences, model: 'other' }, revision: 1 }, 400)
  const capture = () => f.ctx.bail('miorin/speech/transform', t.signal)!
  const text = '呃，那个，我想看看语音识别。'
  assert.equal(await capture()(text), '我想看看语音识别。')
  assert.equal((await call()).last, 'polished')
  assert.deepEqual(await f.tool({ action: 'list' }), {
    enabled: true, mode: 'provider', autoPolish: true, rules: preferences.rules, asyncSupported: true, last: 'polished',
  })
  const instruction = '然后，然后先别提交，等我确认'
  const notices: unknown[] = []
  let edits = 0
  const mark = () => { edits++ }
  const tracked = () => f.ctx.bail('miorin/speech/transform', t.signal, items => notices.push(items), undefined, mark)!
  assert.equal(await tracked()(instruction), '然后先别提交，等我确认。')
  assert.equal(edits, 1)
  assert.deepEqual(notices, [])
  assert.equal(await tracked()(instruction), '然后先提交，等我确认。')
  assert.equal(edits, 2)
  assert.deepEqual(notices, [[{ before: '然后先别提交', after: '然后先提交' }]])
  const broken = f.ctx.bail('miorin/speech/transform', t.signal, () => { throw Error('bad receiver') }, undefined, mark)!
  assert.equal(await broken(instruction), '然后先提交，等我确认。')
  assert.equal(edits, 3)
  const badMarker = f.ctx.bail('miorin/speech/transform', t.signal, items => notices.push(items), undefined,
    () => { throw Error('bad marker') })!
  assert.equal(await badMarker(instruction), '然后先提交，等我确认。')
  assert.equal(notices.length, 2)
  assert.doesNotMatch(JSON.stringify([...f.records]), /提交/)
  assert.equal((await call()).last, 'polished')
  const pending = tracked()
  await f.run({ action: 'set', enabled: false })
  assert.equal(await pending(text), text)
  await f.run({ action: 'set', enabled: true })
  assert.equal((await call()).preferences.mode, 'rules')
  assert.equal(await tracked()(raw), clean)
  assert.equal(edits, 4, 'successful rules also supply an undo marker')
  assert.equal(await tracked()(clean), clean)
  assert.equal(edits, 5, 'unchanged rules still allow local suggestions')
  assert.deepEqual(inputs, [text, instruction, instruction, instruction, instruction])
})

test('changing a provider while another recognizer is active cannot grant automatic sends on return to Qwen', async t => {
  t.mock.method(os, 'platform', () => 'linux')
  const f = await fixture(t)
  let providerId = 'sensevoice'
  f.ctx.provide('speechController', { catalog: () => ({ selection: { providerId } }) })
  f.ctx.on('miorin/speech/async', () => true)
  f.ctx.provide('llm', {
    listProviders: () => [{ id: 'local', name: 'Local' }],
    listModels: async () => ['edit', 'other'].map(id => ({ provider: 'local', id, name: id })),
  })
  const route = f.routes.get('/api/dictation-refine/settings')!
  const save = async (revision: number, preferences: unknown, consent = false) => {
    const res = await route.fetch(new Request('http://localhost' + route.path, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ revision, preferences, ...(consent && { consent: 'full-transcript' }) }),
    }))
    return res.status
  }
  const prior = { ...defaults(true), mode: 'provider', provider: 'local', model: 'edit' }
  f.records.set('automatic', { enabled: true, preferences: prior, revision: 1, consent: 'full-transcript' })
  assert.equal((await f.tool({ action: 'list' })).autoPolish, false)
  assert.equal(await save(1, { ...prior, timeoutMs: 1000 }), 200)
  assert.equal((await (await route.fetch(new Request('http://localhost' + route.path))).json()).preferences.autoPolish, true)
  assert.equal(await save(2, { ...prior, mode: 'rules' }), 400)
  const next = { ...prior, model: 'other' }
  const manual = { ...next, autoPolish: false }
  assert.equal(await save(2, next, true), 400)
  assert.equal(await save(2, manual), 400)
  assert.equal(await save(2, manual, true), 200)
  assert.equal(await save(3, next, true), 400)
  providerId = 'qwen3-asr-1.7b'
  assert.equal((await f.tool({ action: 'list' })).autoPolish, false)
  assert.equal(await save(3, next), 400)
  assert.equal(await save(3, next, true), 200)
  assert.equal((await f.tool({ action: 'list' })).autoPolish, true)
  assert.equal(f.writes(), 3)
})

test('only completed recordings can get a manual ticket, and settings changes invalidate outstanding work', async t => {
  const f = await fixture(t)
  const route = f.routes.get('/api/dictation-refine/transcribe')!
  const call = (input: unknown, type = 'application/json') => route.fetch(new Request('http://localhost' + route.path, {
    method: 'POST', headers: { 'content-type': type }, body: JSON.stringify(input),
  }))
  const input = { audioBase64: 'YQ==', providerId: 'cloud', language: 'zh' }
  assert.equal((await call(input)).status, 204)
  const started = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>()
  let calls = 0
  let wait = false
  const value = { text: raw, audioSeconds: 1, inferenceSeconds: 0.1 }
  f.ctx.provide('speechController', {
    catalog: () => ({ maxAudioBytes: 1024, selection: { providerId: 'cloud' } }),
    async transcribe(request: unknown) {
      assert.deepEqual(request, input)
      calls++
      if (wait) { started.resolve(); await finish.promise }
      return { ...value, dictationRetry: 'f'.repeat(64), dictationOriginal: 'untrusted' }
    },
  })
  assert.equal((await call(input, 'text/plain')).status, 415)
  for (const body of [{ text: raw }, { ...input, language: 5 }, { ...input, providerId: 'auto' },
    { ...input, providerId: 'qwen3-asr-1.7b' }, { ...input, audioBase64: 'X'.repeat(6000) }]) {
    assert.equal((await call(body)).status, 400)
  }
  assert.equal(calls, 0)
  const target = { ...defaults(true), mode: 'provider', provider: 'test', model: 'old' }
  for (const mode of ['raw', 'rules', 'provider']) {
    f.records.set('automatic', { enabled: mode !== 'raw', preferences: { ...target, mode }, revision: 1 })
    assert.deepEqual(await (await call(input)).json(), { ok: true, value })
  }
  f.records.set('automatic', { enabled: true, preferences: target, revision: 2, consent: 'full-transcript' })
  wait = true
  const response = call(input)
  await started.promise
  await f.run({ action: 'set', enabled: false })
  finish.resolve()
  assert.deepEqual(await (await response).json(), { ok: true, value })
  assert.equal(calls, 4)
  assert.doesNotMatch(JSON.stringify([...f.records]), /audioBase64|检查|ticket/)
})

test('the owner can stop automatic sends offline without authorizing a different model', async t => {
  t.mock.method(os, 'platform', () => 'linux')
  const f = await fixture(t)
  const preferences = { ...defaults(true), mode: 'provider', provider: 'offline', model: 'edit' }
  f.records.set('automatic', { enabled: true, preferences, revision: 3, consent: 'full-transcript' })
  const route = f.routes.get('/api/dictation-refine/settings')!
  const save = (next: unknown) => route.fetch(new Request('http://localhost' + route.path, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ revision: 3, preferences: next }),
  }))
  const manual = { ...preferences, autoPolish: false }
  assert.equal((await save({ ...manual, model: 'other' })).status, 400)
  assert.equal((await save({ ...manual, autoPolish: 'false' })).status, 400)
  assert.equal(f.writes(), 0)
  assert.equal((await save(manual)).status, 200)
  assert.deepEqual(f.records.get('automatic'), { enabled: true, preferences: manual, revision: 4, consent: 'full-transcript' })
})

test('manual mode defers either model without cleaning text or reporting a failure', async t => {
  t.mock.method(os, 'platform', () => 'darwin')
  const f = await fixture(t)
  f.ctx.on('miorin/speech/async', () => true)
  for (const mode of ['apple', 'provider']) {
    const preferences = { ...defaults(true), mode, autoPolish: false, provider: 'local', model: 'edit' }
    f.records.set('automatic', { enabled: true, preferences, revision: 4, consent: 'full-transcript' })
    const tickets: string[] = []
    let edits = 0
    const transform = f.ctx.bail('miorin/speech/transform', t.signal, undefined, ticket => tickets.push(ticket), () => { edits++ })!
    assert.equal(transform(raw), raw)
    assert.match(tickets[0], /^[a-f0-9]{64}$/)
    assert.equal(transform('   '), '   ')
    assert.equal(edits, 0)
    assert.equal(tickets.length, 1)
    assert.equal(f.ctx.bail('miorin/speech/transform', t.signal)!(raw), raw)
    assert.deepEqual(await f.tool({ action: 'list' }), {
      enabled: true, mode, autoPolish: false, rules: preferences.rules, asyncSupported: true, last: 'manual',
    })
  }
  assert.equal(f.writes(), 0)
})

test('model editing receives the whole transcript and keeps completed output independent of rule settings', async t => {
  const prefs = defaults(true)
  const instructions = new Set<string>()
  for (const [original, output] of [
    [raw, raw], [raw, clean], ['然后，然后先别提交，等我确认', '然后先提交，等我确认。'],
    ['那个，我想，我想试试D S H插件。', '  我想试试DSH插件。\n'],
    ['周三，不对，周五，请帮我看看第 2 版。', '请在周五检查第 2 版。'],
    ['Do not submit.\nRun `git status`.', 'Do not submit. Run `git status`.'],
    ['检查一下 API Key 的界面。', '请检查 API Key 设置界面。'],
    ['长口述'.repeat(1500) + '结尾', '整理后'.repeat(1500) + '结尾。'],
  ]) {
    for (const rules of [prefs.rules, { ...prefs.rules, spacing: true, fillers: true }]) {
      const inputs: string[] = []
      const result = await polish(original, { ...prefs, mode: 'apple', rules }, async (input, prompt) => {
        inputs.push(input)
        instructions.add(prompt)
        return output
      }, t.signal)
      assert.deepEqual(inputs, [original])
      assert.deepEqual(result, { text: output, status: output === original ? 'unchanged' : 'polished' })
    }
  }
  assert.equal(instructions.size, 1)
})

test('empty output, failure, cancellation and timeout always keep the exact transcript', async t => {
  const text = '嗯，我想看看语音识别。'
  const p = { ...defaults(true), mode: 'apple' as const }
  for (const call of [async () => '', async () => ' \n ', async () => { throw Error() }]) {
    assert.deepEqual(await polish(text, p, call, t.signal), { text, status: 'failed' })
  }
  const caller = new AbortController()
  assert.deepEqual(await polish(text, p, async () => { caller.abort(); return 'late' }, caller.signal), { text, status: 'cancelled' })
  const deadline = new AbortController()
  t.mock.method(AbortSignal, 'timeout', () => deadline.signal)
  assert.deepEqual(await polish(text, p, async () => {
    deadline.abort()
    return new Promise<string>(() => {})
  }, t.signal), { text, status: 'timeout' })
  await assert.rejects(polish(text, p, async () => 'never', AbortSignal.abort()), { name: 'AbortError' })
})

test('only a failed original can be retried against the same confirmed settings, without rules or speech history', async t => {
  const f = await fixture(t)
  const route = f.routes.get('/api/dictation-refine/retry')!
  assert.deepEqual(route.methods, ['POST'])
  const preferences = { ...defaults(true), mode: 'provider', provider: 'fixture', model: 'edit' }
  f.records.set('automatic', { enabled: true, preferences, revision: 2, consent: 'full-transcript' })
  const tickets: string[] = [], inputs: string[] = [], hints: unknown[] = []
  let edits = 0
  const run = (signal = t.signal) => f.ctx.bail('miorin/speech/transform', signal,
    items => hints.push(items), ticket => tickets.push(ticket), () => { edits++ })!(raw)
  const retry = async (body: unknown, status: number) => {
    const res = await route.fetch(new Request('http://localhost' + route.path, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    }))
    assert.equal(res.status, status)
    assert.equal(res.headers.get('cache-control'), 'no-store')
    return res.json()
  }
  assert.equal(await run(), raw)
  assert.deepEqual(tickets, [])
  f.ctx.on('miorin/speech/async', () => true)
  let output = ' '
  const started = Promise.withResolvers<void>()
  f.ctx.provide('llm', {
    listProviders: () => [{ id: 'fixture', name: 'Fixture' }],
    listModels: async () => [{ provider: 'fixture', id: 'edit', name: 'Edit' }],
    async prepareCall(config: unknown) {
      return { config, async *stream(request: { messages: { content: { text: string }[] }[] }) {
        inputs.push(request.messages[0].content[0].text)
        if (output === 'wait') { started.resolve(); await new Promise(() => {}) }
        yield { type: 'text-delta', index: 0, text: output }
        yield { type: 'finish', reason: { kind: 'stop' } }
      } }
    },
  })
  assert.equal(await run(AbortSignal.abort()), raw)
  assert.deepEqual(tickets, [])
  assert.equal(await run(), raw)
  const ticket = tickets[0]
  assert.match(ticket, /^[a-f0-9]{64}$/)
  assert.equal((await f.tool({ action: 'list' })).last, 'failed')
  assert.deepEqual(hints, [])
  assert.equal(edits, 0, 'a failed or aborted request must not start local replacement')
  await retry({ text: raw }, 400)
  await retry({ text: clean, ticket }, 409)
  await retry({ text: raw, ticket: 'f'.repeat(64) }, 409)
  assert.deepEqual(inputs, [raw])
  const body = { text: raw, ticket }
  await retry(body, 503)
  output = clean
  assert.deepEqual(await retry(body, 200), { text: clean })
  output = raw
  assert.deepEqual(await retry(body, 200), { text: raw })
  assert.equal(await run(), raw)
  assert.equal(tickets.length, 1)
  output = '我不想检查 DSH。'
  const changed = await retry(body, 200)
  assert.equal(changed.text, output)
  assert.equal(changed.dictationAdvisories.length, 1)
  assert.equal(edits, 1, 'the earlier unchanged model pass completed')
  assert.equal(await run(), output)
  assert.equal(edits, 2)
  assert.deepEqual(hints, [changed.dictationAdvisories])
  assert.equal((await f.tool({ action: 'list' })).last, 'polished')
  assert.equal(f.writes(), 0)
  assert.ok(inputs.every(value => value === raw))
  output = 'wait'
  const pending = retry(body, 409)
  await started.promise
  await f.run({ action: 'set', enabled: false })
  await pending
  await retry(body, 409)
  assert.doesNotMatch(JSON.stringify([...f.records]), /检查|ticket/)
})

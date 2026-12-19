import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import os from 'node:os'
import { defaults } from '../lib/preferences.js'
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
  await call({ ...first, consent: true }, 400)
  f.ctx.on('miorin/speech/async', () => true)
  let calls = 0
  f.ctx.provide('llm', {
    listProviders: () => [{ id: 'local', name: 'Local' }],
    listModels: async () => ['edit', 'other'].map(id => ({ provider: 'local', id, name: id })),
    async prepareCall(config: unknown) {
      return { config, async *stream() {
        calls++
        yield { type: 'text-delta', index: 0, text: '我想看看语音识别。' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      } }
    },
  })
  await call(first, 400)
  await call({ ...first, preferences: { ...preferences, mode: 'apple' } }, 400)
  await call({ ...first, preferences: { ...preferences, mode: 'rules', timeoutMs: 0 } }, 400)
  assert.equal((await call({ ...first, consent: true })).revision, 1)
  await call({ ...first, consent: true }, 409)
  await call({ preferences: { ...preferences, model: 'other' }, revision: 1 }, 400)
  const capture = () => f.ctx.bail('miorin/speech/transform', t.signal)!
  const text = '那个，我想看看语音识别。'
  assert.equal(await capture()(text), '我想看看语音识别。')
  assert.equal((await call()).last, 'polished')
  assert.deepEqual(await f.tool({ action: 'list' }), {
    enabled: true, mode: 'provider', rules: preferences.rules, asyncSupported: true, last: 'polished',
  })
  assert.equal(await capture()('别提交。'), '别提交。')
  assert.equal((await call()).last, 'protected')
  const pending = capture()
  await f.run({ action: 'set', enabled: false })
  assert.equal(await pending(text), text)
  await f.run({ action: 'set', enabled: true })
  assert.equal((await call()).preferences.mode, 'rules')
  assert.equal(calls, 1)
})

test('model failures, timeout, cancellation and changed content never replace a protected instruction', async t => {
  const text = '嗯，我想看看语音识别。'
  const p = { ...defaults(true), mode: 'apple' as const }
  let result = ''
  const report = (state: string) => { result = state }
  assert.equal(await polish(text, p, async base => base, t.signal, report), '我想看看语音识别。')
  assert.equal(result, 'rules')
  assert.equal(await polish(text, p, async () => '我想看看。', t.signal, report), '我想看看语音识别。')
  assert.equal(result, 'rejected')
  assert.equal(await polish(text, { ...p, fallback: 'raw' }, async () => { throw Error() }, t.signal, report), text)
  assert.equal(result, 'failed')
  const deadline = new AbortController()
  t.mock.method(AbortSignal, 'timeout', () => deadline.signal)
  assert.equal(await polish(text, p, async () => {
    deadline.abort()
    return new Promise<string>(() => {})
  }, t.signal, report), '我想看看语音识别。')
  assert.equal(result, 'timeout')
  await assert.rejects(polish(text, p, async () => 'never', AbortSignal.abort(), report), { name: 'AbortError' })
})

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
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
      assert.equal(spec.name, 'dictation_review')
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
    const route = routes.get('/api/dictation-review/automatic')!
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
    run, tool, start, mounted, routes, tools, records,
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
  assert.deepEqual(await f.run({ action: 'set', enabled: false }), await f.tool({ action: 'list' }))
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

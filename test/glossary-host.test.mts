import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve as absolute } from 'node:path'
import { test, type TestContext } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import type { ConnectionFetchRoute } from '@deepseek-ai/dsh-client-connection'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { Workspace } from '@deepseek-ai/dsh-workspace'
import {
  glossaryRoute, glossaryTool, openGlossary, registerGlossary,
  type GlossaryVersion, type GlossaryView, type ResolvedGlossary,
} from '../lib/glossary-host.js'
import { bundledGlossary } from '../lib/glossary-source.js'
import { compileTerms, type Rule } from '../lib/glossary.js'

type Store = Pick<Awaited<ReturnType<typeof openGlossary>>, 'run'>
type Schema = { parse(value: unknown): unknown }
interface FixtureSpec {
  name: string
  version: number
  global: { initial: unknown, schema: Schema }
  tables: { workspaces: { valueSchema: Schema } }
}

function fixture(t: TestContext, seed?: { global: unknown, workspaces: Record<string, unknown> }) {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  const spaces = [
    { id: 'a', title: 'Same', path: '/a', sessionIds: ['sa'] },
    { id: 'b', title: 'Same', path: '/b', sessionIds: ['sb'] },
  ]
  const records = new Map(Object.entries(seed?.workspaces ?? {}))
  let global = seed?.global
  const state = { rejectWrite: false, rejectRead: false, locked: false, opens: 0, closes: 0, writes: 0 }
  ctx.provide('workspaceRegistry', { list: () => spaces, get: (id: string) => spaces.find(s => s.id === id) })
  ctx.provide('sessionPersistence', { stat: async (id: string) => id === 'single' ? { header: { id } } : undefined })
  ctx.provide('sandboxPolicy', { resolve: ({ session }: { session: { mode: string } }) => ({ mode: session.mode }) })
  ctx.provide('storageDomain', { async open(spec: FixtureSpec) {
    assert.equal(spec.name, 'qwen3_glossary')
    assert.equal(spec.version, 1)
    assert.deepEqual(Object.keys(spec.tables), ['workspaces'])
    state.opens++
    if (state.locked) throw Error('already-open')
    const parser = spec.tables.workspaces.valueSchema
    for (const [key, value] of records) records.set(key, parser.parse(value))
    global = global === undefined ? spec.global.initial : spec.global.schema.parse(global)
    return {
      global: {
        get() {
          if (state.rejectRead) throw Error('read failed')
          return global
        },
        async set(value: unknown) {
          if (state.rejectWrite) throw Error('disk full')
          global = spec.global.schema.parse(value)
          state.writes++
        },
      },
      table(name: string) {
        assert.equal(name, 'workspaces')
        return {
          get: (key: string) => records.get(key),
          async put(key: string, value: unknown) {
            records.set(key, parser.parse(value))
            state.writes++
          },
        }
      },
      async close() { state.closes++ },
    }
  } })
  return { ctx, spaces, state }
}

async function view(store: Store, input: unknown): Promise<GlossaryView> {
  const result = await store.run(input)
  assert.ok('base' in result)
  return result
}

const list = (store: Store, workspaceId: string | null = null) => view(store, { action: 'list', workspaceId })
async function save(store: Store, workspaceId: string | null, rules: Rule[]) {
  return view(store, { action: 'save', workspaceId, rules, version: (await list(store, workspaceId)).version })
}
async function resolve(store: Store, sessionId: string): Promise<ResolvedGlossary> {
  const result = await store.run({ action: 'resolve', sessionId })
  assert.ok('rules' in result && !('base' in result))
  return result
}
function check(store: Store, sessionId: string, { workspaceId, version }: GlossaryVersion) {
  return store.run({ action: 'check', sessionId, workspaceId, version })
}
const term = (from: string, to: string | null): Rule => ({ from, to })
const endpoint = 'http://localhost/api/dictation-refine/glossary'
const request = (body: unknown, type = 'application/json') => new Request(endpoint, {
  method: 'POST', headers: { 'Content-Type': type }, body: JSON.stringify(body),
})
function execution(mode = 'danger-full-access', id = 'sa', signal = new AbortController().signal) {
  const session: { id: string, mode?: string } = { id, mode }
  return { agent: { session }, signal } as ToolRunContext
}

test('takes over the original v1 records and two-source snapshot without rewriting them', async t => {
  const { software, ai } = bundledGlossary()
  software.version = '9.2.0'
  software.words.legacytool = 'LegacyTool'
  const global = { rev: 'old-global', enabled: false, rules: [term('ios', 'Ios')], snapshot: { software, ai } }
  const workspace = { rev: 'old-workspace', rules: [term('ios', 'IOS'), term('github', null)] }
  const { ctx, state } = fixture(t, { global, workspaces: { a: workspace } })
  const store = await openGlossary(ctx)
  const original = await list(store)
  assert.deepEqual(original.rules, global.rules)
  assert.equal(original.base.enabled, false)
  assert.match(original.base.name, /CasePolice 9\.2\.0/)
  const a = await list(store, 'a')
  assert.deepEqual(a.rules, workspace.rules)
  assert.deepEqual(JSON.parse(a.version), ['a', original.base.name, global.rev, workspace.rev])
  assert.equal(state.writes, 0)
  await store.run({ action: 'base', workspaceId: null, enabled: true, version: original.version })
  await store.close()
  const reopened = await openGlossary(ctx)
  const text = 'ios github legacytool ip 地址和单元侧试'
  const corrections = async (id: string) => compileTerms((await resolve(reopened, id)).rules).match(text).map(r => r.to)
  assert.deepEqual(await corrections('sa'), ['IOS', 'LegacyTool', 'IP 地址', '单元测试'])
  assert.deepEqual(await corrections('sb'), ['Ios', 'GitHub', 'LegacyTool', 'IP 地址', '单元测试'])
  await reopened.close()
})

test('workspaces inherit global spellings, isolate overrides, mask and restore across reopens', async t => {
  const { ctx, spaces } = fixture(t)
  let store = await openGlossary(ctx)
  const initial = await resolve(store, 'sa')
  const global = await save(store, null, [term('ios', 'Ios'), term('Deep Seek Harness', 'DeepSeek Harness')])
  await assert.rejects(check(store, 'sa', initial), { code: 'changed' })
  await save(store, 'a', [term('ios', 'IOS'), term('github', null)])
  await save(store, 'b', [term('apple', 'Apple')])
  spaces[0].title = 'New Title'
  await store.close()
  store = await openGlossary(ctx)
  const a = await resolve(store, 'sa'), b = await resolve(store, 'sb')
  const draft = 'ios 和 github 上的 Deep Seek Harness、apple。'
  const corrected = (result: ResolvedGlossary) => compileTerms(result.rules).match(draft).map(rule => rule.to)
  assert.deepEqual(corrected(a), ['IOS', 'DeepSeek Harness'])
  assert.deepEqual(corrected(b), ['Ios', 'GitHub', 'DeepSeek Harness', 'Apple'])
  assert.deepEqual(corrected(await resolve(store, 'single')), ['Ios', 'GitHub', 'DeepSeek Harness'])
  assert.ok(!a.rules.some(rule => rule.from === 'apple'))
  await check(store, 'sa', a)
  await assert.rejects(check(store, 'sb', a), { code: 'changed' })
  await save(store, 'a', [])
  await assert.rejects(check(store, 'sa', a), { code: 'changed' })
  assert.deepEqual(corrected(await resolve(store, 'sa')), ['Ios', 'GitHub', 'DeepSeek Harness'])
  await store.run({ action: 'base', workspaceId: null, enabled: false, version: global.version })
  assert.deepEqual(corrected(await resolve(store, 'sb')), ['Ios', 'DeepSeek Harness', 'Apple'])
  await assert.rejects(check(store, 'sb', b), { code: 'changed' })
  await assert.rejects(resolve(store, 'absent'), { code: 'unavailable' })
  spaces[1].sessionIds.push('sa')
  await assert.rejects(resolve(store, 'sa'), { code: 'unavailable' })
  spaces.shift()
  await assert.rejects(list(store, 'a'), { code: 'changed' })
  await store.close()
})

test('parallel writes, pending updates, failed storage and malformed requests preserve user choices', async t => {
  const { ctx, state } = fixture(t)
  let finish!: () => void
  const store = await openGlossary(ctx, previous => new Promise(resolve => { finish = () => resolve(previous) }))
  const route = glossaryRoute(store)
  assert.equal(route.path, new URL(endpoint).pathname)
  assert.deepEqual(route.methods, ['POST'])
  const post = (body: unknown, type?: string) => route.fetch(request(body, type))
  const version = (await list(store)).version
  const command = { action: 'save', version, workspaceId: null, rules: [term('ios', 'Ios')] }
  assert.equal((await post(command, 'text/plain')).status, 415)
  const duplicate = await post({ ...command, rules: [term('foo', 'Bar'), term('Foo', null)] })
  assert.equal(duplicate.status, 400)
  assert.deepEqual(await duplicate.json(), { error: 'duplicate' })
  assert.equal((await post({ action: 'base', workspaceId: 'a', enabled: false, version })).status, 400)
  assert.equal((await post({ action: 'base', workspaceId: null, enabled: 'no', version })).status, 400)
  assert.equal((await post({ action: 'update', workspaceId: 'b', version })).status, 400)
  assert.equal((await post(null)).status, 400)
  assert.equal(state.writes, 0)
  const waiting = post({ action: 'update', version, workspaceId: null })
  const results = await Promise.all([post(command), post({ ...command, rules: [] })])
  assert.deepEqual(results.map(r => r.status), [200, 409])
  assert.equal(results[0].headers.get('cache-control'), 'no-store')
  finish()
  assert.equal((await waiting).status, 409)
  const saved = await list(store)
  state.rejectWrite = true
  assert.equal((await post({ ...command, version: saved.version, rules: [] })).status, 503)
  assert.deepEqual(await list(store), saved)
  await store.close()
})

test('installing a release keeps personal spellings, masks and the disabled setting across restarts', async t => {
  const { ctx } = fixture(t)
  const store = await openGlossary(ctx, async previous => {
    const next = structuredClone(previous)
    next.software.version = '9.3.0'
    next.software.words.futuretool = 'FutureTool'
    return next
  })
  const global = await save(store, null, [term('github', 'Github')])
  await save(store, 'a', [term('qwen', null)])
  const off = await store.run({ action: 'base', enabled: false, workspaceId: null, version: global.version })
  const before = await resolve(store, 'sa')
  const tool = glossaryTool(ctx, store)
  const result = JSON.parse(await tool.execute({ action: 'update', scope: 'global', version: off.version }, execution()))
  assert.equal(result.base.enabled, false)
  assert.match(result.base.name, /9\.3\.0/)
  await assert.rejects(check(store, 'sa', before), { code: 'changed' })
  await store.close()
  const reopened = await openGlossary(ctx)
  assert.deepEqual((await list(reopened)).base, result.base)
  assert.deepEqual((await list(reopened)).rules, global.rules)
  await reopened.run({ action: 'base', enabled: true, workspaceId: null, version: result.version })
  const effective = compileTerms((await resolve(reopened, 'sa')).rules)
  assert.deepEqual(effective.match('github qwen futuretool').map(x => x.to), ['Github', 'FutureTool'])
  await reopened.close()
})

test('tool requires full access and uses the same current-workspace store and version checks', async t => {
  const { ctx } = fixture(t)
  const store = await openGlossary(ctx)
  const tool = glossaryTool(ctx, store)
  assert.equal(tool.name, 'dictation_glossary')
  const call = async (args: object, mode?: string, id?: string) =>
    JSON.parse(await tool.execute({ scope: 'workspace', ...args }, execution(mode, id)))
  await assert.rejects(call({ action: 'list' }, 'workspace-write'), { code: 'denied' })
  await assert.rejects(call({ action: 'list', scope: 'global' }, 'read-only'), { code: 'denied' })
  await assert.rejects(call({ action: 'list' }, undefined, 'single'), { code: 'unavailable' })
  const mixed = await call({ action: 'list', query: 'IP 地址' })
  assert.deepEqual(mixed.inherited.map((item: Rule) => item.to), ['IP地址'])
  const { version } = await call({ action: 'list' })
  const put = { action: 'put', version, from: 'Git Hub', to: 'GitHub' }
  await assert.rejects(call(put, 'workspace-write'), { code: 'denied' })
  await assert.rejects(call({ ...put, query: 1 }), { code: 'invalid' })
  assert.deepEqual((await list(store, 'a')).rules, [])
  const added = await call(put)
  assert.deepEqual(added.rules, (await list(store, 'a')).rules)
  assert.deepEqual((await list(store, 'b')).rules, [])
  await assert.rejects(call({ action: 'remove', version, from: 'Git Hub' }), { code: 'changed' })
  const muted = await call({ action: 'disable', version: added.version, from: 'GitHub' })
  assert.equal(muted.rules[1].to, null)
  assert.deepEqual((await call({ action: 'remove', version: muted.version, from: 'GitHub' })).rules, added.rules)
  await store.close()
})

test('failed initialization releases the domain and the next requests share one retry', async t => {
  const { ctx, state } = fixture(t)
  state.locked = true
  const routes = new Map<string, ConnectionFetchRoute>()
  ctx.provide('connection', { fetch: { register(route: ConnectionFetchRoute) {
    routes.set(route.path, route)
    return () => { routes.delete(route.path) }
  } } })
  const mounted = await ctx.plugin(registerGlossary)
  const route = routes.get(new URL(endpoint).pathname)
  assert.ok(route)
  const post = () => route.fetch(request({ action: 'list', workspaceId: null }))
  const unavailable = await post()
  assert.equal(unavailable.status, 503)
  assert.deepEqual(await unavailable.json(), { error: 'unavailable' })
  state.locked = false
  state.rejectRead = true
  assert.equal((await post()).status, 503)
  assert.equal(state.closes, 1)
  state.rejectRead = false
  const results = await Promise.all([post(), post()])
  assert.deepEqual(results.map(r => r.status), [200, 200])
  assert.equal(state.opens, 3)
  await mounted.dispose()
  assert.equal(routes.size, 0)
  assert.equal(state.closes, 2)
  assert.equal((await post()).status, 503)
  assert.equal(state.opens, 3)
})

test('desktop owner route, independent same-name workspaces, durable reload and cleanup', {
  skip: !process.env.DICTATION_GLOSSARY_DESKTOP && 'Run under the DSH desktop Node runtime', timeout: 20000,
}, async t => {
  const install = process.env.DSH_INSTALL_DIR
  assert.ok(install)
  const load = createRequire(join(install, 'package.json'))
  const { Context: DesktopContext } = load('@deepseek-ai/cordis')
  const { WorkspaceRegistry } = load('@deepseek-ai/dsh-workspace')
  const prefix = 'dictation-glossary-test-'
  const dir = await mkdtemp(join(tmpdir(), prefix))
  const ctx = new DesktopContext()
  t.after(async () => {
    await ctx.fiber.dispose()
    assert.equal(dirname(absolute(dir)), absolute(tmpdir()))
    assert.ok(basename(dir).startsWith(prefix))
    await rm(dir, { recursive: true, force: true })
  })
  const sessions = ['A', 'B'].map(name => ({ header: {
    id: randomUUID(), version: 1, createdAt: Date.now(), isSeeded: false, cwd: join(dir, name),
  } }))
  for (const { header } of sessions) await mkdir(header.cwd)
  ctx.provide('sessionPersistence', { list: async () => sessions, stat: async (id: string) => sessions.find(s => s.header.id === id) })
  ctx.provide('systemPrompt', { tools: () => () => {} })
  ctx.provide('sandboxPolicy', { resolve: () => ({ mode: 'danger-full-access' }) })
  for (const [name, config] of [['storage'], ['storage-json', { root: join(dir, 'store') }], ['storage-domain', { backend: 'json' }],
    ['client-connection', {}], ['tools', {}], ['tool-registry-native', {}]]) {
    const p = load('@deepseek-ai/dsh-' + name)
    await ctx.plugin(p.default ?? p, config)
  }
  await ctx.plugin(WorkspaceRegistry, {})
  const connection = ctx.get('connection')
  const handler = connection.createSharedFetchHandler('/api')
  const post = (body: unknown, peer = connection.browserPeer): Promise<Response> => handler.fetch(request(body), peer)
  const store: Store = { async run(body) {
    const res = await post(body)
    const text = await res.text()
    assert.equal(res.status, 200, text.slice(0, 120))
    return JSON.parse(text)
  } }
  const registered: Workspace[] = ctx.get('workspaceRegistry').list()
  await Promise.all(registered.map(ws => ws.setTitle('Same')))
  const [a, b] = sessions.map(s => registered.find(ws => ws.sessionIds.some(id => id === s.header.id)))
  assert.ok(a && b && a.id !== b.id)
  // Simulate the outgoing plugin owning and writing its original v1 domain.
  const schema = { parse: (value: unknown) => value }
  const previous = await ctx.get('storageDomain').open({
    name: 'qwen3_glossary', version: 1,
    global: { initial: { rev: '0', rules: [], enabled: true }, schema },
    tables: { workspaces: { valueSchema: schema } },
  })
  await previous.global.set({ rev: 'v1-global', rules: [term('old', 'Old')], enabled: true })
  await previous.table('workspaces').put(a.id, { rev: 'v1-a', rules: [term('local', 'Local')] })
  const mounted = await ctx.plugin(registerGlossary)
  const query = { action: 'list', workspaceId: null }
  assert.equal((await post(query, { principal: { kind: 'guest' } })).status, 403)
  assert.equal((await post(query)).status, 503)
  await previous.close()
  assert.deepEqual((await list(store)).rules, [term('old', 'Old')])
  assert.deepEqual((await list(store, a.id)).rules, [term('local', 'Local')])
  assert.deepEqual((await list(store, b.id)).rules, [])
  const { count, speechCount, mixedCount } = (await list(store)).base
  assert.deepEqual([count, speechCount, mixedCount], [845, 72, 101])
  await save(store, null, [term('global', 'Global')])
  await save(store, a.id, [term('apple', 'Apple'), term('mac版本', null), term('单元侧试', '测试项')])
  const tools: Context['tools'] = ctx.get('tools')
  const tool = tools.get('dictation_glossary')
  assert.ok(tool)
  const exec = execution('danger-full-access', b.sessionIds[0], t.signal)
  await tool.execute({ action: 'put', scope: 'workspace', from: 'canvas', to: 'Canvas', version: (await list(store, b.id)).version }, exec)
  await mounted.dispose()
  assert.equal((await post(query)).status, 404)
  assert.equal(tools.get('dictation_glossary'), undefined)
  const restarted = await ctx.plugin(registerGlossary)
  for (const [ws, expected] of [[a, 'Apple'], [b, 'Canvas']] as const) {
    const result = await resolve(store, ws.sessionIds[0])
    assert.equal(result.workspaceId, ws.id)
    const index = compileTerms(result.rules)
    assert.deepEqual(index.match('global apple canvas').map(rule => rule.to), ['Global', expected])
    assert.deepEqual(index.match('mac 版本和单元侧试').map(rule => [rule.to, rule.preselect]),
      ws === a ? [['测试项', false]] : [['Mac 版本', true], ['单元测试', false]])
  }
  await restarted.dispose()
  assert.equal((await post(query)).status, 404)
  assert.equal(tools.get('dictation_glossary'), undefined)
})

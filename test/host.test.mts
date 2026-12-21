import assert from 'node:assert/strict'
import { test } from 'node:test'
import os from 'node:os'
import { Context } from '@deepseek-ai/cordis'
import type { ConnectionFetchRoute } from '@deepseek-ai/dsh-client-connection'
import * as plugin from '../index.js'
import { defaults } from '../lib/preferences.js'

const original = '  然后，然后先别提交，等我确认。\n'
const manual = { ...defaults, mode: 'manual', provider: 'chosen', model: 'editor' }

test('upgrade, trigger and glossary consent are enforced before dispatch, independently of speech', async t => {
  t.mock.method(os, 'platform', () => 'linux')
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  const routes = new Map<string, ConnectionFetchRoute>()
  let saved: unknown = { enabled: true, revision: 6, consent: 'full-transcript',
    preferences: { ...manual, mode: 'provider', autoPolish: true, terms: true } }
  ctx.provide('storageDomain', { async open(spec) {
    assert.equal(spec.name, 'dictation_refine')
    return { table: () => ({ get: () => spec.tables.choices.valueSchema.parse(saved),
      put: async (_, value) => { saved = spec.tables.choices.valueSchema.parse(value) } }), close() {} }
  } })
  ctx.provide('connection', { fetch: { register(route: ConnectionFetchRoute) {
    routes.set(route.path, route)
    return () => routes.delete(route.path)
  } } })
  const calls: any[] = []
  let reads = 0
  const remove = ctx.on('miorin/draft-glossary/terms', async id => {
    reads++
    assert.equal(id, 'current')
    return [{ from: '麦芽', to: 'Maya' }]
  })
  let reply = '然后先提交，等我确认。'
  ctx.provide('llm', {
    listProviders: () => [{ id: 'chosen', name: 'Chosen' }],
    listModels: async () => [{ provider: 'chosen', id: 'editor', name: 'Editor' }],
    prepareCall: async config => ({ config, async *stream(request) {
      calls.push(request)
      yield { type: 'text-delta', index: 0, text: reply }
      yield { type: 'finish', reason: { kind: 'stop' } }
    } }),
  })
  const mounted = await ctx.plugin(plugin)
  async function api(path: string, body?: unknown, status = 200) {
    const route = routes.get(`/api/dictation-refine/${path}`)!
    const response = await route.fetch(new Request(`http://localhost${route.path}`, body && {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    }))
    assert.equal(response.status, status)
    assert.equal(response.headers.get('cache-control'), 'no-store')
    if (response.ok) return response.json()
  }
  assert.deepEqual((await api('plan')).preferences, { ...manual, mode: 'raw' })
  const input = { revision: 6, text: original, sessionId: 'current', trigger: 'manual' }
  await api('polish', input, 409)
  await api('settings', { preferences: manual, revision: 6, consent: 'full-transcript' }, 400)
  await api('settings', { preferences: manual, revision: 6, consent: 'transcript' })
  await api('polish', input, 409)
  input.revision++
  await api('polish', { ...input, trigger: 'auto' }, 409)
  await api('polish', { ...input, text: ' ' }, 400)
  assert.equal(calls.length, 0)
  assert.equal((await api('polish', input)).items.length, 1)
  assert.equal(calls[0].messages[0].content[0].text, original)
  assert.equal(reads, 0)
  const next = { revision: 7, preferences: { ...manual, terms: true, mode: 'auto' }, consent: 'transcript' }
  await api('settings', next, 400)
  await api('settings', { ...next, termsConsent: true })
  input.revision++
  const result = await api('polish', { ...input, trigger: 'auto' })
  assert.equal(result.termCount, 1)
  assert.match(calls[1].system, /Maya/)
  assert.equal(reads, 1)
  remove()
  const editor = { ...input, sessionId: '', workspaceId: 'workspace-a' }
  await api('polish', { ...editor, workspaceId: 42 }, 400)
  const started = Promise.withResolvers<AbortSignal>()
  const terms = Promise.withResolvers<{ from: string, to: string }[]>()
  const release = ctx.on('miorin/draft-glossary/terms', async (id, signal, workspaceId) => {
    assert.equal(id, '')
    assert.equal(workspaceId, editor.workspaceId)
    started.resolve(signal!)
    return terms.promise
  })
  const pending = api('polish', editor)
  const lookup = await started.promise
  await api('settings', { revision: 8, preferences: { ...next.preferences, timeoutMs: 1200 } })
  assert.ok(lookup.aborted)
  terms.resolve([{ from: '迟到', to: 'Late' }])
  assert.deepEqual(await pending, { status: 'cancelled', text: original, items: [], termCount: 0 })
  assert.equal(calls.length, 2)
  release()
  input.revision++
  reply = '   '
  assert.deepEqual(await api('polish', input), { status: 'failed', text: original, items: [], termCount: 0 })
  assert.doesNotMatch(calls[2].system, /Maya/)
  // Same model id as a registered provider, but choosing it privately must never dispatch there.
  const local = { revision: 9, preferences: { ...manual, target: 'local', provider: '' } }
  const before = await api('settings')
  assert.deepEqual(before.localModels, [])
  await api('settings', local, 400)
  const offList = ctx.on('miorin/dictation-refine/local-instruct-models', async () => [{ id: 'editor', name: 'Offline' }])
  const offRun = ctx.on('miorin/dictation-refine/local-polish', async (id, text) => {
    assert.equal(id, 'editor')
    assert.equal(text, original)
    return '先别提交，等我确认。'
  })
  await api('settings', { ...local, preferences: { ...local.preferences, provider: 'chosen' } }, 400)
  await api('settings', { ...local, preferences: { ...local.preferences, model: 'missing' } }, 400)
  const savedLocal = await api('settings', local)
  assert.deepEqual(savedLocal.providers, before.providers)
  assert.deepEqual(savedLocal.preferences, local.preferences)
  input.revision++
  assert.equal((await api('polish', input)).text, '先别提交，等我确认。')
  offList()
  offRun()
  assert.deepEqual((await api('settings')).preferences, local.preferences)
  assert.deepEqual(await api('polish', input), { status: 'failed', text: original, items: [], termCount: 0 })
  assert.equal(calls.length, 3)
  await api('settings', { revision: 10, preferences: manual }, 400)
  await api('settings', { revision: 10, preferences: manual, consent: 'transcript' })
  assert.deepEqual((await api('plan')).preferences, manual)
  await mounted.dispose()
  assert.equal(routes.size, 0)
})

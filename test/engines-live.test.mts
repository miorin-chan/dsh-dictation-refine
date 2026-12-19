import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import * as review from '../index.js'
import { cleanTranscript } from '../lib/cleanup.js'

// Optional interoperability test. The consumer package never imports an engine.
const engine = process.env.DICTATION_QWEN_DIR
const audio = process.env.DICTATION_TEST_WAV
test('desktop services keep the provider and the review plugin independent across toggles', {
  skip: !engine && 'Set DICTATION_QWEN_DIR under the desktop Node runtime', timeout: 90000,
}, async t => {
  assert.ok(engine && isAbsolute(engine) && process.env.DSH_INSTALL_DIR)
  const load = createRequire(join(process.env.DSH_INSTALL_DIR, 'package.json'))
  const qwen = await import(pathToFileURL(join(engine, 'index.js')).href)
  const { Context } = load('@deepseek-ai/cordis')
  const ctx = new Context()
  const directory = await mkdtemp(join(tmpdir(), 'dictation-integration-'))
  t.after(async () => {
    await ctx.fiber.dispose()
    assert.equal(dirname(resolve(directory)), resolve(tmpdir()))
    assert.ok(basename(directory).startsWith('dictation-integration-'))
    await rm(directory, { recursive: true, force: true })
  })
  const providerId = 'qwen3-asr-1.7b'
  const choice = { model: 'qwen3-asr-0.6b-8bit', cleanup: true }
  ctx.provide('sessionPersistence', { stat: async () => undefined })
  ctx.provide('workspaceRegistry', { list: () => [] })
  ctx.provide('systemPrompt', { tools: () => () => {} })
  ctx.provide('sandboxPolicy', { resolve: () => ({ mode: 'workspace-write' }) })
  for (const [name, config] of [
    ['storage'], ['storage-json', { root: join(directory, 'profile') }], ['storage-domain', { backend: 'json' }],
    ['experimental-speech-to-text', { defaultProvider: providerId }], ['client-connection', {}],
    ['typert-registry'], ['experimental-api-speech-to-text', {}], ['tools', {}], ['tool-registry-native', {}],
  ]) {
    const builtin = load('@deepseek-ai/dsh-' + name)
    await ctx.plugin(builtin.default ?? builtin, config)
  }
  const storage = ctx.get('storageDomain')
  const prior = await storage.open({ name: 'qwen3_asr', version: 1,
    tables: { choices: { valueSchema: { parse: (row: unknown) => row } } } })
  await prior.table('choices').put('voice', choice)
  await prior.close()
  const speech = ctx.get('speechToText')
  const tools = ctx.get('tools')
  const connection = ctx.get('connection')
  const handler = connection.createSharedFetchHandler('/api')
  const call = (path: string, input?: unknown, peer = connection.browserPeer): Promise<Response> => handler.fetch(
    new Request('http://localhost/api/' + path, input && typeof input === 'object' ? {
      method: 'POST', body: JSON.stringify(input), headers: { 'content-type': 'application/json' },
    } : undefined), peer)
  const preference = 'dictation-refine/automatic'
  const glossary = 'dictation-refine/glossary'
  const list = { action: 'list', workspaceId: null }
  const mountVoice = () => ctx.plugin(qwen, {
    runtimeDirectory: audio ? join(engine, '.mlx-runtime') : join(directory, 'empty'),
    ...(audio && process.env.DSH_HOME && { dataRoot: join(process.env.DSH_HOME, 'speech-to-text', 'qwen3-asr') }),
    // Force a different fallback so a reset cannot be mistaken for migration.
    modelDirectory: join(directory, 'external'),
  })
  assert.equal((await call(preference)).status, 404)
  assert.equal((await call(glossary, list)).status, 404)
  assert.equal(speech.listProviders().length, 0)
  const standalone = await ctx.plugin(review)
  assert.equal((await (await call(preference)).json()).enabled, false)
  assert.equal((await (await call(glossary, list)).json()).base.count, 845)
  assert.equal(storage.get('qwen3_asr'), undefined)
  assert.equal(speech.listProviders().length, 0)
  assert.equal((await call(preference, undefined, { principal: { kind: 'guest' } })).status, 403)
  const voice = await mountVoice()
  assert.equal(speech.listProviders().length, 1)
  const spec = speech.resolve({ audio: new Uint8Array(44) })
  assert.equal(spec.provider.active.model.id, choice.model)
  assert.equal((await (await call(preference)).json()).enabled, true)
  const modelList = await (await call('qwen3-asr/models')).json()
  assert.equal(modelList.using, true)
  assert.ok(!('cleanup' in modelList))
  assert.equal((await call('qwen3-asr/glossary', list)).status, 404)
  assert.equal(tools.get('qwen3_asr_glossary'), undefined)
  assert.ok(tools.get('dictation_glossary') && tools.get('dictation_cleanup'))

  if (audio) {
    assert.ok(isAbsolute(audio))
    await spec.provider.active.inspect()
    const controller = ctx.get('speechController')
    const audioBase64 = (await readFile(audio)).toString('base64')
    const transcribe = async (): Promise<string> => (await controller.transcribe({ audioBase64 }, t.signal)).text
    await call(preference, { action: 'set', enabled: false })
    const before = await transcribe()
    assert.ok(before.trim())
    await call(preference, { action: 'set', enabled: true })
    const after = await transcribe()
    assert.equal(after, cleanTranscript(before))
    t.diagnostic(`MLX 0.6B 8-bit · ${before.length} → ${after.length} characters`)
  }

  const raw = { text: '呃，我想，我想查看 D S H 的识别结果。我先，我先别提交。', audioSeconds: 3, inferenceSeconds: .22 }
  const cleaned = '我想查看 DSH 的识别结果。我先，我先别提交。'
  t.mock.method(spec.provider.active, 'transcribe', async () => raw)
  const transcribe = () => speech.transcribe(spec, t.signal)
  assert.deepEqual(await transcribe(), { ...raw, text: cleaned })
  await standalone.dispose()
  assert.deepEqual(await transcribe(), raw)
  assert.equal((await call(preference)).status, 404)
  assert.equal((await call(glossary, list)).status, 404)
  assert.equal(tools.get('dictation_cleanup'), undefined)
  assert.equal(tools.get('dictation_glossary'), undefined)
  assert.ok(tools.get('qwen3_asr_models'))
  const both = await ctx.plugin(review)
  assert.equal((await (await call(preference)).json()).enabled, true)
  assert.equal((await transcribe()).text, cleaned)
  assert.equal((await call(preference, { action: 'set', enabled: false })).status, 200)
  assert.deepEqual(await transcribe(), raw)
  assert.deepEqual(storage.get('qwen3_asr').table('choices').get('voice'), choice)
  await voice.dispose()
  assert.equal(speech.listProviders().length, 0)
  assert.equal((await call('qwen3-asr/models')).status, 404)
  assert.equal((await call(glossary, list)).status, 200)
  await both.dispose()
  const restored = await mountVoice()
  const again = await ctx.plugin(review)
  assert.equal((await (await call(preference)).json()).enabled, false)
  assert.equal(speech.resolve({ audio: new Uint8Array() }).provider.active.model.id, choice.model)
  await again.dispose()
  await restored.dispose()
  assert.equal(speech.listProviders().length, 0)
})

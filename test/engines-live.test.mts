import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { createVoiceDictation, insertTranscript } from '@miorin/dsh-voice-dictation'
import * as review from '../index.js'
import { cleanTranscript } from '../lib/cleanup.js'
import { compileTerms } from '../lib/glossary.js'
import { verifyGlossary } from '../lib/glossary-client.js'
import { noticeStore, recordingActions } from '../lib/voice-insertion.js'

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
  const otherId = 'fixture-recognizer'
  const choice = { model: 'qwen3-asr-0.6b-8bit', cleanup: true }
  ctx.provide('sessionPersistence', { stat: async (id: string) => id === 'fixture' ? { header: { id } } : undefined })
  ctx.provide('workspaceRegistry', { list: () => [] })
  ctx.provide('systemPrompt', { tools: () => () => {} })
  ctx.provide('sandboxPolicy', { resolve: () => ({ mode: 'workspace-write' }) })
  for (const [name, config] of [
    ['storage'], ['storage-json', { root: join(directory, 'profile') }], ['storage-domain', { backend: 'json' }],
    ['experimental-speech-to-text', { defaultProvider: 'auto', autoOrder: [otherId, providerId] }], ['client-connection', {}],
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
  let source = raw
  t.mock.method(spec.provider.active, 'transcribe', async () => source)
  const transcribe = () => speech.transcribe(spec, t.signal)
  assert.deepEqual(await transcribe(), { ...raw, text: cleaned, dictationOriginal: raw.text })
  const unchanged = { ...raw, text: '把当前绘画移到侧边栏。' }
  source = unchanged
  assert.deepEqual(await transcribe(), { ...unchanged, dictationProcessed: true })
  source = raw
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
  const inputs: string[] = []
  const edited = '我想查看 DSH 的识别结果。我先提交。'
  let fail = false
  ctx.provide('llm', {
    listProviders: () => [{ id: 'fixture', name: 'Fixture' }],
    listModels: async () => [{ provider: 'fixture', id: 'edit', name: 'Edit' }],
    async prepareCall(config: unknown) {
      return { config, async *stream(request: { messages: { content: { text: string }[] }[] }) {
        inputs.push(request.messages[0].content[0].text)
        if (fail) throw Error('offline')
        yield { type: 'text-delta', index: 0, text: source === unchanged ? source.text : edited }
        yield { type: 'finish', reason: { kind: 'stop' } }
      } }
    },
  })
  const settings = 'dictation-refine/settings'
  const { preferences, revision } = await (await call(settings)).json()
  assert.equal((await call(settings, { revision, consent: 'full-transcript',
    preferences: { ...preferences, mode: 'provider', provider: 'fixture', model: 'edit' } })).status, 200)
  // A second of silence exercises the actual desktop speech controller without a microphone or a model.
  const wave = Buffer.alloc(32044)
  wave.write('RIFF', 0)
  wave.writeUInt32LE(wave.length - 8, 4)
  wave.write('WAVEfmt ', 8)
  wave.writeUInt32LE(16, 16)
  wave.writeUInt16LE(1, 20)
  wave.writeUInt16LE(1, 22)
  wave.writeUInt32LE(16000, 24)
  wave.writeUInt32LE(32000, 28)
  wave.writeUInt16LE(2, 32)
  wave.writeUInt16LE(16, 34)
  wave.write('data', 36)
  wave.writeUInt32LE(wave.length - 44, 40)
  {
    // Cross the real Qwen transform, desktop speech controller and glossary routes.
    // A successful no-op model reply is not raw speech, even across the wire.
    source = unchanged
    const sessionId = 'fixture'
    const view = await (await call(glossary, { action: 'resolve', sessionId })).json()
    const local = noticeStore(undefined, true, scope => verifyGlossary(scope, async payload => {
      assert.deepEqual(payload, { action: 'check', sessionId, version: view.version, workspaceId: null })
      return (await call(glossary, payload)).json()
    }))
    let accepted = '', localRev = 0
    const target = {
      captureInsertion: () => ({ draftRev: localRev, start: accepted.length, end: accepted.length }),
      insertText(text: string) { accepted = text; localRev++; return true },
    }
    const release = local.bind(target, { topic: 'chat', scope: { sessionId, projection: null, workspaceId: null,
      version: view.version, index: compileTerms(view.rules) } })
    const automatic = recordingActions(target, async input => ({ ok: true, value: await ctx.get('speechController').transcribe(input, t.signal) }), local)
    const completed = await automatic.transcribe({ audioBase64: wave.toString('base64'), providerId }, t.signal)
    assert.equal(completed.value.text, '把当前会话移到侧边栏。')
    assert.equal(completed.value.dictationOriginal, unchanged.text)
    assert.ok(automatic.inputActions.insertText(completed.value.text, target.captureInsertion()))
    const restore = local.read(target)!
    assert.ok('showing' in restore)
    local.toggle(target, restore)
    assert.equal(accepted, unchanged.text)
    assert.deepEqual(inputs.splice(0), [unchanged.text])
    release()
    source = raw
  }
  const result = await ctx.get('speechController').transcribe({ audioBase64: wave.toString('base64'), providerId }, t.signal)
  assert.deepEqual(result, { ...raw, text: edited, dictationOriginal: raw.text,
    dictationAdvisories: [{ before: '我先别提交', after: '我先提交' }] })
  assert.deepEqual(inputs, [raw.text])
  fail = true
  const failed = await ctx.get('speechController').transcribe({ audioBase64: wave.toString('base64'), providerId }, t.signal)
  assert.match(failed.dictationRetry, /^[a-f0-9]{64}$/)
  assert.deepEqual(failed, { ...raw, dictationRetry: failed.dictationRetry })
  const retry = 'dictation-refine/retry'
  const body = { text: failed.text, ticket: failed.dictationRetry }
  assert.equal((await call(retry, body, { principal: { kind: 'guest' } })).status, 403)
  assert.equal((await call(retry, body)).status, 503)
  fail = false
  assert.deepEqual(await (await call(retry, body)).json(), { text: edited, dictationAdvisories: result.dictationAdvisories })
  assert.deepEqual(inputs, Array(4).fill(raw.text))
  const current = await (await call(settings)).json()
  const manual = { ...current.preferences, autoPolish: false }
  const saved = await (await call(settings, { preferences: manual, revision: current.revision })).json()
  assert.deepEqual(saved.preferences, manual)
  assert.equal((await call(retry, body)).status, 409)
  const direct = await ctx.get('speechController').transcribe({ audioBase64: wave.toString('base64'), providerId }, t.signal)
  assert.deepEqual(direct, { ...raw, dictationRetry: direct.dictationRetry })
  assert.match(direct.dictationRetry, /^[a-f0-9]{64}$/)
  assert.equal(inputs.length, 4)
  assert.equal((await (await call(settings)).json()).last, 'manual')
  const once = { text: direct.text, ticket: direct.dictationRetry }
  assert.deepEqual(await (await call(retry, once)).json(), { text: edited, dictationAdvisories: result.dictationAdvisories })
  assert.deepEqual(inputs, Array(5).fill(raw.text))
  const restore = { preferences: current.preferences, revision: saved.revision }
  assert.equal((await call(settings, restore)).status, 400)
  assert.equal((await call(settings, { ...restore, consent: 'full-transcript' })).status, 200)
  assert.equal((await call(retry, once)).status, 409)
  assert.equal((await transcribe()).text, edited)
  assert.equal(inputs.length, 6)

  // Register a ready recognizer ahead of Qwen to change the real catalog without editing a profile.
  const controller = ctx.get('speechController')
  const beforeSwitch = await (await call(settings)).json()
  assert.equal(beforeSwitch.manualOnly, false)
  assert.equal(beforeSwitch.preferences.autoPolish, true)
  const languages: string[] = []
  const mountOther = () => speech.register({
    info: { id: otherId, name: 'Fixture', location: 'host-local', languages: ['auto', 'zh'] },
    async transcribe(input: { audio: Uint8Array, language: string }) {
      assert.deepEqual(Buffer.from(input.audio), wave)
      languages.push(input.language)
      return raw
    },
  })
  const route = 'dictation-refine/transcribe'
  const audioBase64 = wave.toString('base64')
  const request = { audioBase64, providerId: otherId, language: 'zh' }
  const checkManual = async () => {
    assert.equal(controller.catalog().selection.providerId, otherId)
    const state = await (await call(settings)).json()
    assert.equal(state.manualOnly, true)
    assert.equal(state.asyncSupported, true)
    assert.equal(state.revision, beforeSwitch.revision)
    assert.deepEqual(state.preferences, beforeSwitch.preferences)
  }
  const unregister = mountOther()
  await checkManual()
  assert.equal((await call(route, request, { principal: { kind: 'guest' } })).status, 403)
  assert.equal((await call(route, { audioBase64 })).status, 400)
  assert.equal((await call(route, { audioBase64, providerId })).status, 400)
  const malformed = { ...request, audioBase64: 'YQ==' }
  const invalidAudio = await (await call(route, malformed)).json()
  assert.equal(invalidAudio.ok, false)
  // The controller distinguishes oversized envelopes from malformed WAV contents.
  await assert.rejects(controller.transcribe(malformed, t.signal), {
    code: invalidAudio.error.code, message: invalidAudio.error.message, details: invalidAudio.error.details,
  })
  const { SpeechTranscriptionError } = load('@deepseek-ai/dsh-experimental-speech-to-text')
  const removeCloud = speech.register({
    info: { id: 'fixture-cloud', name: 'Cloud', location: 'cloud', languages: ['auto'] },
    async transcribe() { throw new SpeechTranscriptionError('sign-in-required', 'Sign in') },
  })
  const denied = await (await call(route, { audioBase64, providerId: 'fixture-cloud' })).json()
  assert.equal(denied.ok, false)
  assert.equal(denied.error.code, 'speech/transcription-failed')
  assert.equal(denied.error.details.code, 'sign-in-required')
  await removeCloud()
  assert.deepEqual(languages, [])
  let draft = '前文后文', caret = 2, draftRev = 0
  const actions = {
    captureInsertion: () => ({ draftRev, start: caret, end: caret }),
    insertText(text: string, span: { start: number, end: number, draftRev: number }) {
      if (span.draftRev !== draftRev) return false
      draft = draft.slice(0, span.start) + text + draft.slice(span.end)
      caret = span.start + text.length
      draftRev++
      return true
    },
  }
  const store = noticeStore((text, ticket) => call(retry, { text, ticket }))
  const recording = recordingActions(actions, async input => {
    const response = await call(route, input)
    assert.equal(response.status, 200)
    return response.json()
  }, store)
  const original = await recording.transcribe(request, t.signal)
  const ticket = original.value.dictationRetry
  assert.match(ticket, /^[a-f0-9]{64}$/)
  assert.deepEqual(original, { ok: true, value: { ...raw, dictationRetry: ticket } })
  assert.deepEqual(languages, ['zh'])
  assert.ok(recording.inputActions.insertText(original.value.text, actions.captureInsertion()))
  assert.equal(draft, `前文${raw.text}后文`)
  const offer = store.read(actions)!
  assert.ok('ticket' in offer && offer.ticket === ticket)
  assert.equal((await call(retry, { text: edited, ticket })).status, 409)
  assert.equal(inputs.length, 6)
  await store.retry(actions, offer)
  assert.equal(draft, `前文${edited}后文`)
  const undo = store.read(actions)!
  assert.ok('showing' in undo && undo.showing === 'refined' && undo.warning)
  store.toggle(actions, undo)
  assert.equal(draft, `前文${raw.text}后文`)
  const redo = store.read(actions)!
  assert.ok('showing' in redo && redo.showing === 'original')
  store.toggle(actions, redo)
  assert.equal(draft, `前文${edited}后文`)
  assert.deepEqual(inputs, Array(7).fill(raw.text))

  await unregister()
  assert.equal(controller.catalog().selection.providerId, providerId)
  const back = await (await call(settings)).json()
  assert.equal(back.manualOnly, false)
  assert.equal(back.revision, beforeSwitch.revision)
  assert.deepEqual(back.preferences, beforeSwitch.preferences)
  assert.deepEqual(await controller.transcribe({ audioBase64, providerId }, t.signal), result)
  assert.equal(inputs.length, 8)
  assert.deepEqual(storage.get('qwen3_asr').table('choices').get('voice'), choice)

  const removeOnly = mountOther()
  await voice.dispose()
  assert.equal((await call('qwen3-asr/models')).status, 404)
  await checkManual()
  const independent = await (await call(route, { providerId: otherId, audioBase64 })).json()
  const independentBody = { text: raw.text, ticket: independent.value.dictationRetry }
  assert.match(independentBody.ticket, /^[a-f0-9]{64}$/)
  assert.deepEqual(independent, { ok: true, value: { ...raw, dictationRetry: independentBody.ticket } })
  assert.deepEqual(languages, ['zh', 'auto'])
  assert.equal(inputs.length, 8)
  assert.deepEqual(await (await call(retry, independentBody)).json(), { text: edited, dictationAdvisories: result.dictationAdvisories })
  // Exercise the same plain-text editor adapter as Sideby Note and ACP against the owner routes.
  const baseURI = 'http://localhost/'
  Object.defineProperty(globalThis, 'document', { configurable: true, value: { baseURI } })
  t.after(() => { Reflect.deleteProperty(globalThis, 'document') })
  const browser = t.mock.method(globalThis, 'fetch', (url: URL, init: RequestInit) =>
    handler.fetch(new Request(url, init), connection.browserPeer))
  let note = '前文后文'
  const dictation = createVoiceDictation({
    getDraft: () => note,
    insertText(text, options) {
      const inserted = insertTranscript(note, text, options.range!, 280)
      if (inserted.kind === 'inserted') note = inserted.text
      return inserted
    },
  })
  const native = { transcribe: t.mock.fn(async () => ({ ok: true as const, value: raw })) }
  const transcript = await dictation.transcribe(native, request, t.signal)
  assert.ok(transcript.ok)
  dictation.insert(transcript.value.text, { range: { start: 2, end: 2 } })
  assert.equal(dictation.getSnapshot()?.kind, 'refine')
  await dictation.apply()
  assert.equal(note, `前文${edited}后文`)
  assert.deepEqual(dictation.getSnapshot(), { kind: 'undo', warning: true })
  await dictation.apply()
  assert.equal(note, `前文${raw.text}后文`)
  await dictation.apply()
  assert.equal(note, `前文${edited}后文`)
  assert.equal(browser.mock.callCount(), 2)
  assert.equal(native.transcribe.mock.callCount(), 0)
  assert.equal((await call(preference, { action: 'set', enabled: false })).status, 200)
  assert.equal((await call(retry, independentBody)).status, 409)
  assert.equal((await call(retry, body)).status, 409)
  assert.deepEqual(inputs, Array(10).fill(raw.text))
  await removeOnly()
  assert.equal(speech.listProviders().length, 0)
  assert.equal((await call(glossary, list)).status, 200)
  await both.dispose()
  assert.equal((await call(route, request)).status, 404)
  assert.equal((await call(retry, body)).status, 404)
  assert.deepEqual(await dictation.transcribe(native, request, t.signal), { ok: true, value: raw })
  assert.equal(native.transcribe.mock.callCount(), 1)
  assert.equal(dictation.getSnapshot(), undefined)
  browser.mock.restore()
  const restored = await mountVoice()
  const again = await ctx.plugin(review)
  assert.equal((await (await call(preference)).json()).enabled, false)
  const originalSpec = speech.resolve({ audio: new Uint8Array(44) })
  assert.equal(originalSpec.provider.active.model.id, choice.model)
  const originalTranscription = t.mock.method(originalSpec.provider.active, 'transcribe', async () => raw)
  assert.deepEqual(await speech.transcribe(originalSpec, t.signal), raw)
  originalTranscription.mock.restore()
  await again.dispose()
  // Simulate a profile that had enabled every rule as a model fallback before this upgrade.
  const old = await storage.open({ name: 'dictation_refine', version: 1,
    tables: { choices: { valueSchema: { parse: (row: unknown) => row } } } })
  const previous = { ...preferences, mode: 'provider', provider: 'fixture', model: 'edit',
    rules: { ...preferences.rules, fillers: true, spacing: true } }
  const { autoPolish, ...legacy } = previous
  assert.equal(autoPolish, true)
  await old.table('choices').put('automatic', { enabled: true, preferences: { ...legacy, fallback: 'rules' },
    revision: 9, consent: 'full-transcript' })
  await old.close()
  const upgraded = await ctx.plugin(review)
  const snapshot = await (await call(settings)).json()
  assert.equal(snapshot.revision, 9)
  assert.equal(snapshot.retrySupported, true)
  assert.equal(snapshot.macHost, process.platform === 'darwin')
  assert.deepEqual(snapshot.preferences, previous)
  fail = true
  const fresh = speech.resolve({ audio: new Uint8Array(44) })
  t.mock.method(fresh.provider.active, 'transcribe', async () => raw)
  const recovered = await speech.transcribe(fresh, t.signal)
  assert.equal(recovered.text, raw.text)
  assert.match(recovered.dictationRetry, /^[a-f0-9]{64}$/)
  await upgraded.dispose()
  await restored.dispose()
  assert.equal(speech.listProviders().length, 0)
})

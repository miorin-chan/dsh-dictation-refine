import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Context } from '@deepseek-ai/cordis'
import type { ConfigureCall, GenerateOptions, LlmCallConfig, LlmModelInfo, ReasoningEffortId, StreamChunk } from '@deepseek-ai/dsh-llm'
import { frameTranscript, polishExample } from '../lib/polish.js'
import { listModels, listProviders, polishProvider } from '../lib/provider.js'

const route = { provider: 'chosen', model: 'editor' }
const model: LlmModelInfo = { provider: route.provider, id: route.model, name: 'Editor' }
const delta: StreamChunk = { type: 'text-delta', index: 1, text: 'draft' }
const stop: StreamChunk = { type: 'finish', reason: { kind: 'stop' } }
const transcript = 'synthetic text'
const instructions = 'Return edited text only.'

function context(llm?: unknown) {
  return { get(key: string) { assert.equal(key, 'llm'); return llm } } as unknown as Context
}

function fixture(chunks: StreamChunk[] = [delta, stop]) {
  const controller = new AbortController()
  const { signal } = controller
  const requests: GenerateOptions[] = []
  const catalog: LlmModelInfo[] = [model, { ...model, id: 'image', inputModalities: ['image'] }]
  const llm = {
    listProviders: () => [{ id: 'first', name: 'Other' }, { id: route.provider, name: 'Chosen' }],
    async listModels(provider: string) {
      assert.equal(provider, route.provider)
      return catalog
    },
    async prepareCall(config: LlmCallConfig, received: AbortSignal, configure: ConfigureCall) {
      assert.deepEqual(config, route)
      assert.equal(received, signal)
      const controls = configure({}, { ...model, reasoning: { efforts: [
        { id: 'off' as ReasoningEffortId, name: 'Off' },
        { id: 'high' as ReasoningEffortId, name: 'High' },
      ] } })
      return {
        config: { ...config, ...controls, maxTokens: 512 },
        async *stream(options: GenerateOptions) {
          requests.push(options)
          yield* chunks
        },
      }
    },
  }
  const ctx = context(llm)
  const polish = (provider = route.provider, id = route.model) => polishProvider(ctx, provider, id, transcript, instructions, signal)
  return { ctx, controller, signal, llm, catalog, requests, polish }
}

test('a missing service or stale selection never falls back to another provider or model', async () => {
  const { ctx, signal, catalog, requests, polish } = fixture()
  assert.deepEqual(listProviders(context()), [])
  assert.deepEqual(await listModels(context(), route.provider, signal), [])
  await assert.rejects(polishProvider(context(), route.provider, route.model, transcript, instructions, signal), /Missing/)
  assert.deepEqual(listProviders(ctx), [{ id: 'first', name: 'Other' }, { id: 'chosen', name: 'Chosen' }])
  assert.deepEqual(await listModels(ctx, route.provider, signal), [{ id: 'editor', name: 'Editor' }])
  assert.deepEqual(await listModels(ctx, 'unknown', signal), [])
  for (const [provider, id] of [['', 'editor'], ['unknown', 'editor'], ['chosen', ''], ['chosen', 'image'], ['chosen', 'other']]) {
    await assert.rejects(polish(provider, id), /Missing|unavailable/)
  }
  catalog.length = 0
  await assert.rejects(polish(), /unavailable/)
  assert.deepEqual(requests, [])
})

test('refuses changed routes and unavailable models at preparation time', async () => {
  const { llm, polish, requests } = fixture()
  const prepare = llm.prepareCall
  llm.prepareCall = async (...args) => {
    const call = await prepare(...args)
    return { ...call, config: { ...call.config, model: 'substitute' } }
  }
  await assert.rejects(polish(), /unavailable/)
  llm.prepareCall = async (...args) => ({ ...await prepare(...args), inputModalities: ['image'] })
  await assert.rejects(polish(), /unavailable/)
  llm.prepareCall = async () => { throw new Error('offline') }
  await assert.rejects(polish(), /offline/)
  assert.deepEqual(requests, [])
})

test('sends only one request-only input and returns completed text without reasoning or duplicate deltas', async () => {
  const edited = '  先看看语音输入。'.repeat(80)
  const { polish, requests, signal } = fixture([
    { type: 'reasoning-delta', index: 0, text: 'private' },
    { type: 'block-end', index: 0, block: { type: 'reasoning', text: 'private' } },
    { type: 'block-start', index: 1, blockType: 'text' }, delta,
    { type: 'block-end', index: 1, block: { type: 'text', text: edited } },
    { type: 'text-delta', index: 2, text: ' 再决定。\n' }, stop,
  ])
  const framed = frameTranscript(transcript).prompt
  const example = polishExample(transcript)
  assert.deepEqual(await polish(), { text: edited + ' 再决定。\n', prefixCount: 0 })
  assert.deepEqual(requests, [{ ...route, reasoningEffort: 'off', maxTokens: 512, signal,
    purpose: 'dictation-refine', system: instructions,
    messages: [
      { role: 'user', content: [{ type: 'text', text: example.prompt }] },
      {
        id: 'dictation-refine-example',
        role: 'assistant',
        source: { kind: 'model', ...route },
        content: [{ type: 'text', text: example.response }],
      },
      { role: 'user', content: [{ type: 'text', text: framed }] },
    ],
  }])
})

test('prepared context can shrink optional data or drop the 1-shot example without shrinking the framed original', async () => {
  const { llm, ctx, signal, requests } = fixture()
  const prepare = llm.prepareCall
  const framed = frameTranscript(transcript).prompt
  const example = polishExample(transcript)
  const baseFixed = 128 + 512 + Buffer.byteLength(instructions + framed)
  const exampleBytes = Buffer.byteLength(example.prompt) + Buffer.byteLength(example.response)
  const prefixes = ['词\n', '词汇\n']
  for (const available of [7, 6, 4, 3, 0]) {
    const contextWindow = baseFixed + exampleBytes + available
    llm.prepareCall = async (...args) => ({ ...await prepare(...args), context: { contextWindow } })
    const result = await polishProvider(ctx, route.provider, route.model, transcript, instructions, signal, prefixes)
    const count = available >= 7 ? 2 : available >= 4 ? 1 : 0
    assert.deepEqual(result, { text: 'draft', prefixCount: count })
    assert.equal(requests.at(-1)?.system, instructions)
    assert.deepEqual(requests.at(-1)?.messages, [
      { role: 'user', content: [{ type: 'text', text: example.prompt }] },
      {
        id: 'dictation-refine-example',
        role: 'assistant',
        source: { kind: 'model', ...route },
        content: [{ type: 'text', text: example.response }],
      },
      { role: 'user', content: [{ type: 'text', text: (prefixes[count - 1] ?? '') + framed }] },
    ])
  }
  // When the context window cannot fit the 1-shot example alongside the framed original, drop only the example.
  llm.prepareCall = async (...args) => ({ ...await prepare(...args), context: { contextWindow: baseFixed + 10 } })
  const tight = await polishProvider(ctx, route.provider, route.model, transcript, instructions, signal, prefixes)
  assert.deepEqual(tight, { text: 'draft', prefixCount: 2 })
  assert.deepEqual(requests.at(-1)?.messages, [
    { role: 'user', content: [{ type: 'text', text: prefixes[1] + framed }] },
  ])
  assert.equal(requests.length, 6)
})

test('rejects partial, truncated, failed, cancelled, empty and tool output without retry', async () => {
  const failure = { code: 'test', message: 'sensitive diagnostics' }
  const invalid: StreamChunk[][] = [
    [delta], [stop], [{ ...delta, text: ' ' }, stop], [delta, stop, delta],
    [{ type: 'block-start', blockType: 'text', index: 1 }, delta, stop],
    [delta, { type: 'finish', reason: { kind: 'max-tokens' } }],
    [delta, { type: 'finish', reason: { kind: 'error', failure } }],
    [delta, { type: 'finish', reason: { kind: 'aborted', failure } }],
    [delta, { type: 'finish', reason: { kind: 'tool-calls' } }],
    [delta, { type: 'block-start', blockType: 'tool-call', index: 2 }, stop],
  ]
  for (const chunks of invalid) {
    const { polish, requests } = fixture(chunks)
    await assert.rejects(polish(), /Incomplete model output|Unsuccessful model completion|Unexpected/)
    assert.equal(requests.length, 1)
  }
})

test('cancels before dispatch and while a non-cancellable catalog lookup is pending', async () => {
  const { ctx, controller, llm, signal, requests, polish } = fixture()
  let finish!: (models: LlmModelInfo[]) => void
  const lookup = new Promise<LlmModelInfo[]>(resolve => { finish = resolve })
  llm.listModels = () => lookup
  const pending = [polish(), listModels(ctx, route.provider, signal)]
  controller.abort()
  for (const operation of [...pending, polish()]) await assert.rejects(operation, { name: 'AbortError' })
  finish([model])
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(requests, [])
})

test('cancellation after partial text wins even if the provider later emits stop', async () => {
  const { controller, llm, polish } = fixture()
  const prepare = llm.prepareCall
  llm.prepareCall = async (...args) => ({
    ...await prepare(...args),
    async *stream(options) {
      assert.equal(options.signal, controller.signal)
      yield delta
      controller.abort()
      yield stop
    },
  })
  await assert.rejects(polish(), { name: 'AbortError' })
})

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { edit, LIGHT_WHISPER_PROMPT, outputBudgetFor, validEnvelope, type EditBackend } from '../lib/local-edit.js'

const request = { profile: 'dictationPolish' as const, text: ' 开会\n', instructions: '整理', prefixes: ['A\n', 'A B\n', 'A B C\n'] }
const chatOptions = { enable_thinking: false, tool_choice: 'none' }

function fixture(counts: number[], result: Record<string, unknown> = {}, expectedPredict?: number) {
  const prompts: string[] = []
  const calls: string[] = []
  let cleared = 0
  const context = {
    getFormattedChat(messages: { role: string; content: string }[], template: string, options: typeof chatOptions) {
      assert.equal(template, '')
      assert.deepEqual(options, chatOptions)
      return { prompt: messages.map(m => `${m.role}:${m.content}`).join('\n') + '\nassistant:' }
    },
    async tokenize(prompt: string) {
      prompts.push(prompt)
      return { tokens: new Int32Array(counts.shift()), has_media: false }
    },
    async completion({ messages, n_predict, temperature, ...options }: {
      messages: { role: string; content: string }[]
      n_predict: number
      temperature: number
      enable_thinking: false
      tool_choice: 'none'
    }) {
      assert.deepEqual(options, chatOptions)
      assert.equal(messages[0].role, 'system')
      assert.equal(messages.at(-1)!.role, 'user')
      if (expectedPredict !== undefined) assert.equal(n_predict, expectedPredict)
      assert.equal(temperature, 0)
      calls.push(messages.at(-1)!.content)
      return {
        text: '开会。', stopped_eos: true, stopped_limited: false, context_full: false,
        interrupted: false, truncated: false, ...result,
      }
    },
    clearCache(clear: boolean) {
      assert.equal(clear, true)
      cleared += 1
    },
  }
  return { context, calls, prompts, cleared: () => cleared }
}

test('outputBudgetFor scales dynamically with input size and clamps between 96 and 2048', () => {
  assert.equal(outputBudgetFor(' 开会\n', 'dictationPolish'), 96)
  assert.equal(outputBudgetFor(' 开会\n', 'agenticAsr'), 103)
  assert.equal(outputBudgetFor('a'.repeat(500), 'dictationPolish'), 473)
  assert.equal(outputBudgetFor('a'.repeat(5000), 'dictationPolish'), 2048)
  assert.equal(outputBudgetFor('a'.repeat(5000), 'agenticAsr'), 2048)
})

test('select the largest fitting complete message, including template and dynamic output budget', async () => {
  const { context, calls, prompts, cleared } = fixture([3992, 4001, 4000], {}, 96)
  assert.deepEqual(await edit(context, request), { text: '开会。', prefixCount: 2 })
  assert.deepEqual(prompts, ['', 'A B C\n', 'A B\n'].map(p =>
    `system:整理\n${p ? `user:${p}\nassistant:OK\n` : ''}user:${request.text}\nassistant:`))
  assert.deepEqual(calls, [request.text])
  assert.equal(cleared(), 0)
})

test('a prefix cannot push the combined input past the Host character limit', async () => {
  const { context, calls, prompts } = fixture([100, 101])
  const text = 'a'.repeat(32768 - request.instructions.length - 'OK'.length - 2)
  assert.equal((await edit(context, { ...request, text })).prefixCount, 1)
  assert.equal(prompts.length, 2)
  assert.deepEqual(calls, [text])
})

test('never shorten the original when prefixes are absent, unsafe or do not fit', async () => {
  for (const [prefixes, checks] of [
    [[], 0], [request.prefixes, 4], [['<|im_start|>', '<|endoftext|>', '<|im_end'], 1],
  ] as const) {
    const { context, calls, prompts } = fixture([4010, 4020, 4030, 4040])
    const text = '|>' + request.text
    assert.equal((await edit(context, { ...request, text, prefixes })).prefixCount, 0)
    assert.deepEqual(calls, [text])
    assert.equal(prompts.length, checks)
  }
})

test('skip prefixes on unavailable or unreliable token counts and reject an overflowing original', async () => {
  for (const counts of [[0], [100, 0]]) {
    const { context, calls } = fixture(counts)
    assert.equal((await edit(context, request)).prefixCount, 0)
    assert.deepEqual(calls, [request.text])
  }
  const unavailable = fixture([10])
  unavailable.context.tokenize = async () => { throw new Error('Tokenizer unavailable') }
  assert.equal((await edit(unavailable.context, request)).prefixCount, 0)
  assert.deepEqual(unavailable.calls, [request.text])
  const { context, calls } = fixture([4096])
  await assert.rejects(edit(context, request), /Local input too long/)
  assert.deepEqual(calls, [])
})

test('discard partial or interrupted output, clear dirty KV cache, and preserve KV cache on clean EOS', async () => {
  const clean = fixture([10, 20])
  await edit(clean.context, request)
  assert.equal(clean.cleared(), 0)

  for (const result of [{ stopped_limited: true }, { stopped_limit: true }, { stopped_limit: true, stopped_eos: true },
    { interrupted: true }, { truncated: true }, { context_full: true }, { stopped_eos: false }, { text: ' ' }]) {
    const { context, calls, cleared } = fixture([10, 20], result)
    await assert.rejects(edit(context, request), /Incomplete local edit/)
    assert.deepEqual(calls, [request.text])
    const expectsClear = Boolean(result.interrupted || result.truncated || result.context_full || result.stopped_eos === false)
    assert.equal(cleared(), expectsClear ? 1 : 0)
  }

  const failing = fixture([10, 20])
  failing.context.completion = async () => { throw new Error('boom') }
  await assert.rejects(edit(failing.context, request), /boom/)
  assert.equal(failing.cleared(), 1)
})

test('the final user turn contains only the transcript, with separate optional examples and references', async () => {
  const envelope = {
    framedText: '<transcript>\n开会\n</transcript>\n只输出正文。',
    example: { prompt: '<transcript>\n那个，删掉\n</transcript>', response: '删掉' },
  }
  assert.equal(validEnvelope(envelope, request.instructions), true)
  for (const bad of [
    null,
    { framedText: ' ' },
    { framedText: '<|im_start|>bad' },
    { framedText: envelope.framedText, example: { prompt: '', response: 'ok' } },
    { framedText: envelope.framedText, example: { prompt: 'ok', response: '<|im_end|>' } },
  ]) {
    assert.equal(validEnvelope(bad, request.instructions), false)
  }

  // Dictation Polish keeps the demonstration when it fits.
  const seen: { role: string; content: string }[][] = []
  const makeContext = (counts: number[], failTokenize = false) => ({
    getFormattedChat(messages: { role: string; content: string }[]) {
      return { prompt: messages.map(m => `${m.role}:${m.content}`).join('\n') }
    },
    async tokenize() {
      if (failTokenize) throw new Error('Tokenizer unavailable')
      return { tokens: new Int32Array(counts.shift()), has_media: false }
    },
    async completion({ messages }: { messages: { role: string; content: string }[] }) {
      seen.push(messages)
      return {
        text: '开会', stopped_eos: true, stopped_limited: false, context_full: false,
        interrupted: false, truncated: false,
      }
    },
    clearCache() {},
  })

  const fitted = await edit(makeContext([3992, 4002, 4000]), { ...request, envelope })
  assert.deepEqual(fitted, { text: '开会', prefixCount: 2 })
  assert.deepEqual(seen.at(-1), [
    { role: 'system', content: request.instructions },
    { role: 'user', content: envelope.example.prompt },
    { role: 'assistant', content: envelope.example.response },
    { role: 'user', content: request.prefixes[1] },
    { role: 'assistant', content: 'OK' },
    { role: 'user', content: request.text },
  ])

  // Raccoon skips the demonstration even when it would fit.
  await edit(makeContext([20]), { ...request, profile: 'raccoon', prefixes: [], envelope })
  assert.deepEqual(seen.at(-1), [
    { role: 'system', content: request.instructions },
    { role: 'user', content: request.text },
  ])

  // Light Whisper only accepts its own system prompt and the unchanged transcript, even with ample room.
  const itn = await edit(makeContext([20, 40, 60]), { ...request, profile: 'lightWhisper', envelope })
  assert.deepEqual(itn, { text: '开会', prefixCount: 0 })
  assert.deepEqual(seen.at(-1), [
    { role: 'system', content: LIGHT_WHISPER_PROMPT },
    { role: 'user', content: request.text },
  ])

  // Drops the example when it pushes input past contextSize - budget.
  const dropped = await edit(makeContext([4002]), { ...request, prefixes: [], envelope })
  assert.deepEqual(dropped, { text: '开会', prefixCount: 0 })
  assert.deepEqual(seen.at(-1), [
    { role: 'system', content: request.instructions },
    { role: 'user', content: request.text },
  ])

  // Falls back cleanly without 1-shot example when tokenizer is unavailable and prefixes are empty.
  const noTok = await edit(makeContext([], true), { ...request, prefixes: [], envelope })
  assert.deepEqual(noTok, { text: '开会', prefixCount: 0 })
  assert.deepEqual(seen.at(-1), [
    { role: 'system', content: request.instructions },
    { role: 'user', content: request.text },
  ])

  // Drops 1-shot example when prefix is present and example does not fit, then still fits prefix without example.
  const prefixNoEx = await edit(makeContext([4010, 3990, 3995]), { ...request, envelope })
  assert.deepEqual(prefixNoEx, { text: '开会', prefixCount: 3 })
  assert.deepEqual(seen.at(-1), [
    { role: 'system', content: request.instructions },
    { role: 'user', content: request.prefixes[2] },
    { role: 'assistant', content: 'OK' },
    { role: 'user', content: request.text },
  ])
})

test('AgenticASR reserves the extra prompt token and removes only its trailing entity list', async () => {
  const input = { ...request, profile: 'agenticAsr' as const, text: 'Please open the the GitHub.' }
  const budget = outputBudgetFor(input.text, 'agenticAsr')
  const limit = 4096 - budget
  const { context, calls, prompts } = fixture([3900, limit, limit - 1], { text: 'Please open GitHub.\n<KEY>[GitHub、API]  ' }, budget)
  assert.deepEqual(await edit(context, input), { text: 'Please open GitHub.', prefixCount: 2 })
  assert.match(prompts[0], /<KEY>/u)
  assert.deepEqual(calls, [input.text])
  const literal = '原样输入 <KEY>[GitHub]'
  assert.deepEqual(await edit(context, { ...input, text: literal }), { text: literal, prefixCount: 0 })
  assert.equal(calls.length, 1)
})

test('a copied reference acknowledgement cannot replace the transcript', async () => {
  const { context, calls } = fixture([100, 150], { text: 'OK' })
  assert.deepEqual(await edit(context, request), { text: request.text, prefixCount: 3 })
  assert.deepEqual(calls, [request.text])
  assert.deepEqual(await edit(context, { ...request, text: 'Um, OK', prefixes: [] }), { text: 'OK', prefixCount: 0 })
})

test('edit accepts an engine-agnostic EditBackend directly', async () => {
  let seenMax = 0
  const backend: EditBackend = {
    async countChatTokens() { return 50 },
    async completeChat(_messages, maxTokens) {
      seenMax = maxTokens
      return {
        text: '开会。\n<KEY>[开会]',
        stopped_eos: true,
        stopped_limited: false,
        context_full: false,
        interrupted: false,
        truncated: false,
      }
    },
  }
  const answer = await edit(backend, { ...request, profile: 'agenticAsr' })
  assert.deepEqual(answer, { text: '开会。', prefixCount: 3 })
  assert.equal(seenMax, outputBudgetFor(request.text, 'agenticAsr'))
})

test('reject leaked markup, incomplete entity lists and out-of-profile annotations', async () => {
  for (const [profile, text] of [
    ['raccoon', '<think>draft</think>开会。'], ['dictationPolish', '开会。<glossary>'],
    ['dictationPolish', '开会。<KEY>[开会]'], ['agenticAsr', '开会。<br/>开会。'],
    ['agenticAsr', '开会。<KEY>[开会'], ['agenticAsr', '<KEY>[开会]'],
    ['agenticAsr', '开会。<KEY>[开会]还有正文'], ['agenticAsr', '开会。<KEY>[A]<KEY>[B]'],
  ] as const) {
    const { context, calls } = fixture([], { text })
    await assert.rejects(edit(context, { ...request, profile, prefixes: [] }), /Incomplete local edit/)
    assert.deepEqual(calls, [request.text])
  }
})

test('mlx-worker normalizes BatchEncoding/UserDict token ids and checks uniform cache offsets', () => {
  const workerPath = fileURLToPath(new URL('../native/mlx-worker.py', import.meta.url))
  const script = `
import ast, json, sys
from collections import UserDict
from collections.abc import Mapping
from types import SimpleNamespace

source = open(sys.argv[1], encoding='utf-8').read()
tree = ast.parse(source)
wanted = {'normalize_token_ids', 'cache_offset'}
nodes = [node for node in tree.body if isinstance(node, ast.FunctionDef) and node.name in wanted]
ns = {'Mapping': Mapping}
exec(compile(ast.Module(body=nodes, type_ignores=[]), sys.argv[1], 'exec'), ns)
norm = ns['normalize_token_ids']
offset = ns['cache_offset']

class FakeTensor:
    def __init__(self, data):
        self._data = data
    def tolist(self):
        return self._data

class AttrWrap:
    def __init__(self, ids):
        self.input_ids = FakeTensor(ids)

assert norm(UserDict({'input_ids': [101, 102], 'attention_mask': [1, 1]})) == [101, 102]
assert norm({'input_ids': [11, 12]}) == [11, 12]
assert norm([[21, 22]]) == [21, 22]
assert norm(FakeTensor([[31, 32]])) == [31, 32]
assert norm(AttrWrap([[41, 42]])) == [41, 42]
assert offset([]) is None
assert offset([SimpleNamespace(offset=12), SimpleNamespace(offset=12)]) == 12
assert offset([SimpleNamespace(offset=12), SimpleNamespace(offset=10)]) is None
assert offset([SimpleNamespace(offset=-1)]) is None
assert offset([SimpleNamespace(offset=True)]) is None
assert offset([SimpleNamespace(offset='12')]) is None
# Ensure protocol send() never executes inside redirect_stdout(sys.stderr).
for node in ast.walk(tree):
    if isinstance(node, ast.With):
        if any('redirect_stdout' in ast.unparse(item.context_expr) for item in node.items):
            for child in ast.walk(ast.Module(body=node.body, type_ignores=[])):
                if isinstance(child, ast.Call) and isinstance(child.func, ast.Name) and child.func.id == 'send':
                    raise AssertionError('send() called inside redirect_stdout block')
print(json.dumps({'ok': True}))
`
  const out = execFileSync('python3', ['-c', script, workerPath], { encoding: 'utf8' })
  assert.deepEqual(JSON.parse(out), { ok: true })
})

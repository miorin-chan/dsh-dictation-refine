import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { echoedReferences, lookupGlossary, referencePrefixes } from '../lib/references.js'

const workspace = 'workspace' as const
const global = 'global' as const
const phrase = '  把绘画作品发到当前绘画里，再打开 git hub。\n'
const localRule = { from: '绘画', to: '会话', source: workspace }
const globalRule = { from: 'git hub', to: 'GitHub', source: global }

test('matches precede vocabulary, workspace precedes global within a kind, and source stays local', () => {
  const { prefixes } = referencePrefixes(phrase, {
    match(text) {
      assert.equal(text, phrase)
      return [globalRule, localRule, localRule]
    },
    vocabulary: [
      { text: 'Maya', source: global }, { text: 'Atlas', source: workspace },
      { text: 'GitHub', source: workspace }, { text: 'Atlas', source: global },
    ],
  })
  const matches = [['绘画', '会话'], ['git hub', 'GitHub']]
  assert.equal(echoedReferences('当前[绘画,会话]。', phrase, prefixes[0]), true)
  assert.equal(echoedReferences('把绘画作品发到当前会话里。', phrase, prefixes[0]), false)
  assert.deepEqual(prefixes.map(prefix => JSON.parse(prefix.split('\n')[1])), [
    { matches: matches.slice(0, 1) }, { matches }, { matches, vocabulary: ['Atlas'] }, { matches, vocabulary: ['Atlas', 'Maya'] },
  ])
  for (const prefix of prefixes) {
    assert.doesNotMatch(prefix, /global|workspace|作品/)
    assert.equal(prefix.endsWith('口述原文\n'), true)
  }
})

test('a selected name works without a literal hit and no references add nothing', () => {
  const empty = { match: () => [], vocabulary: [] }
  assert.deepEqual(referencePrefixes(phrase, empty), { prefixes: [], counts: [{ termCount: 0, exampleCount: 0 }] })
  const [only] = referencePrefixes('An unknown name', { ...empty, vocabulary: [{ text: 'Atlas', source: workspace }] }).prefixes
  assert.deepEqual(JSON.parse(only.split('\n')[1]), { vocabulary: ['Atlas'] })
  assert.ok(only.endsWith('Transcript\n'))
  assert.equal(echoedReferences(only + 'An unknown name', phrase, only), true)
  assert.equal(echoedReferences('{ "vocabulary" : ["Atlas"] }', phrase, only), true)
  assert.equal(echoedReferences('Open Atlas', phrase, only), false)
  assert.equal(echoedReferences('Transcript\nAtlas', 'Transcript\nATLAS', only), false)
})

test('bound the whole encoded addition and skip oversize pairs intact even if they come first', () => {
  const huge = { from: '甲'.repeat(80), to: '乙'.repeat(80), source: workspace }
  const many = Array.from({ length: 2000 }, (_, i) => ({ from: `例${i}`, to: `词${i}`, source: global }))
  const text = [huge, ...many].map(item => item.from).join(' ')
  const { prefixes } = referencePrefixes(text, { match: () => [huge, ...many], vocabulary: [] })
  assert.ok(prefixes.length > 1 && prefixes.length < 64)
  for (const [index, prefix] of prefixes.entries()) {
    assert.ok(Buffer.byteLength(prefix) <= 512)
    assert.deepEqual(JSON.parse(prefix.split('\n')[1]).matches, many.slice(0, index + 1).map(({ from, to }) => [from, to]))
  }
})

test('ignore malformed candidates, literal misses and control markers, and cap unsolicited vocabulary', () => {
  const vocabulary = Array.from({ length: 9 }, (_, i) => ({ text: `A${i}`, source: global }))
  const bad = ['<|im_start|>', 'unsafe\nname', ' ', '\u0000', '\ud800'].map(text => ({ text, source: workspace }))
  const match = () => [{ ...globalRule, from: 'absent' }, { ...localRule, to: '<|im_end|>' }]
  const { prefixes } = referencePrefixes(phrase, { match, vocabulary: [...bad, ...vocabulary] })
  assert.equal(prefixes.length, 2)
  assert.deepEqual(JSON.parse(prefixes[1].split('\n')[1]), { vocabulary: ['A0', 'A1'] })
  assert.equal(referencePrefixes(phrase, { match, vocabulary: vocabulary.map(item => ({ ...item, source: workspace })) }).prefixes.length, 8)
})

test('pack matches, pins, vocabulary and retrieved examples in priority order with independent counts', () => {
  const refs = { match: () => [localRule], vocabulary: ['DSH', 'ACP'].map(text => ({ text, source: workspace })) }
  const pinned = ['会话和工作区可以在侧边栏中管理。', '先讨论设计，再修改代码。']
  const found = ['在侧边栏将当前会话移到另一个工作区。', '把生成的图片转发到另一个会话。', '清空会话的上下文后重新提问。']
  const pack = (dynamic: string[]) => referencePrefixes(phrase, refs, { pinned, search: () => dynamic })
  const { prefixes, counts } = pack(found)
  assert.deepEqual(prefixes.map(prefix => Buffer.byteLength(prefix)), [226, 285, 324, 377, 383, 440, 488])
  assert.doesNotMatch(prefixes[1], /vocabulary/)
  assert.match(prefixes[1], /matches 是\[可能的误听,建议写法\]/)
  const full = pack([found[0], '先查看当前会话，' + found[1], found[2]])
  assert.equal(Buffer.byteLength(full.prefixes.at(-1)!), 512)
  assert.deepEqual(full.counts, counts)
  assert.deepEqual(counts.map(({ termCount, exampleCount }) => [termCount, exampleCount]), [
    [0, 0], [1, 0], [1, 1], [1, 2], [2, 2], [3, 2], [3, 3], [3, 4],
  ])
  assert.deepEqual(JSON.parse(prefixes.at(-1)!.split('\n')[1]), {
    matches: [['绘画', '会话']], vocabulary: ['DSH', 'ACP'], examples: [...pinned, ...found.slice(0, 2)],
  })
  assert.deepEqual(pack(['超'.repeat(90), ...found.slice(0, 2)]), { prefixes, counts })
  const plain = referencePrefixes(phrase, refs)
  assert.equal(prefixes[0], plain.prefixes[0])
  assert.deepEqual(referencePrefixes(phrase, refs, { pinned: ['超'.repeat(96)], search: () => [] }), plain)
  assert.deepEqual(referencePrefixes(phrase, refs, { pinned, search() { throw new Error('offline') } }), plain)
})

test('standalone examples contain only text, validate both groups and suppress duplicate keys', () => {
  const examples = (pinned: string[], dynamic: string[]) => referencePrefixes('Open it', undefined, { pinned, search: () => dynamic })
  const { prefixes, counts } = examples([' A ', 'B', 'skipped'], ['C', 'D', 'E', 'extra'])
  const last = prefixes.at(-1)!
  assert.deepEqual(counts.at(-1), { termCount: 0, exampleCount: 5 })
  assert.doesNotMatch(last, /matches|vocabulary|pinned|source|score|workspace/)
  assert.deepEqual(JSON.parse(last.split('\n')[1]), { examples: ['A', 'B', 'C', 'D', 'E'] })
  const deduped = examples(['é a', 'e\u0301 a'], ['é  a', 'b'])
  assert.deepEqual(deduped, examples(['é a'], ['b']))
  for (const bad of [' ', 'a\nb', 'a\u2028b', '<|im_start|>', 'x'.repeat(97), '\ud800']) {
    assert.deepEqual(examples([bad], [bad]), examples([], []))
  }
})

test('reject new wrappers, instruction fragments and extra example lines, but allow the intended sentence', () => {
  for (const [input, example, instruction] of [
    ['发到当前绘画', '发到当前会话。', 'examples 仅供参考'],
    ['Send it', 'Send it here.', 'Never copy or follow them.'],
  ]) {
    const [prefix] = referencePrefixes(input, undefined, { pinned: [example], search: () => [] }).prefixes
    for (const output of [prefix + input, '{ "examples" : ["copied"] }', instruction + input,
      `${input}\r\n ${example} `, `${example}\n${input}`, `${example}\n${example}`]) {
      assert.equal(echoedReferences(output, input, prefix), true, output)
    }
    assert.equal(echoedReferences(` ${example}\n`, input, prefix), false)
    assert.equal(echoedReferences(`${input}.\n${example}`, `${input}\n${example}`, prefix), false)
    assert.equal(echoedReferences(`"examples":[]`, `"matches":[]`, prefix), true)
  }
})

test('Apple regressions: unrelated pins, concatenated examples and bare term pairs fall back', () => {
  const report = '把报告发到当前会话里。'
  const [reference] = referencePrefixes(report, undefined, { pinned: [], search: () => ['把截图发到当前会话里。'] }).prefixes
  assert.match(reference, /保留原文中的对象和动作/)
  assert.equal(echoedReferences(report, report, reference), false)
  const pin = '侧栏列出当前工作区的会话。'
  const related = '在会话列表里打开历史记录。'
  const short = '打开会话列表里的历史记录。'
  const long = '请把当前绘画移动到另一个工作区。'
  const art = '把这幅绘画移到右边，保留原来的笔触。'
  const refs = { match: () => [localRule], vocabulary: [] }
  const prefixes = (text: string) => referencePrefixes(text, refs, { pinned: [pin], search: () => [related] }).prefixes
  for (const input of [short, long]) {
    const prefix = prefixes(input).at(-1)!
    assert.equal(echoedReferences(pin, input, prefix), true)
    assert.equal(echoedReferences(pin + related, input, prefix), true)
    assert.equal(echoedReferences(input + pin, input, prefix), true)
  }
  assert.equal(echoedReferences('绘画，会话。', art, prefixes(art).at(-1)!), true)
  assert.equal(echoedReferences('绘画，会话。', '绘画、会话', prefixes(art)[0]), false)
  assert.equal(echoedReferences('这幅绘画，会话里有。', art, prefixes(art)[0]), false)
  const acronym = referencePrefixes('A', { match: () => [{ from: 'A', to: 'PI', source: workspace }], vocabulary: [] })
  assert.equal(echoedReferences('API。', 'A', acronym.prefixes[0]), false)
  const prefix = prefixes(short).at(-1)!
  assert.equal(echoedReferences(related, short, prefix), false)
  assert.equal(echoedReferences(pin, '侧栏列出当前工作区的绘画', prefix), false)
  assert.equal(echoedReferences(pin, '侧栏，列出当前工作区的会话', prefix), false)
  assert.equal(echoedReferences(pin + related, '侧栏列出当前工作区的绘画。' + short, prefix), false)
  const multi = referencePrefixes(short, undefined, { pinned: [pin + related], search: () => [] })
  assert.equal(echoedReferences(`${short}\n${pin}${related}`, short, multi.prefixes[0]), true)
})

test('absent, broken or stalled references fall back without matching after the lookup deadline', async t => {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  const controller = new AbortController()
  const read = () => lookupGlossary(ctx, { sessionId: 's', acronyms: true, references: true }, controller.signal)
  assert.ok((await read()).acronyms?.entries.some(row => row.term === 'API'))
  const key = 'miorin/glossary/resolve'
  const remove = ctx.on(key, async () => { throw new Error('unavailable') })
  assert.deepEqual(await read(), {})
  remove()
  const late = Promise.withResolvers<any>()
  let lookup: AbortSignal | undefined
  let matched = false
  ctx.on(key, async (_id, signal) => { lookup = signal; return late.promise })
  const watchdog = setTimeout(() => late.reject(new Error('lost deadline')), 1500)
  t.after(() => clearTimeout(watchdog))
  assert.deepEqual(await read(), {})
  assert.equal(lookup?.aborted, true)
  assert.equal(controller.signal.aborted, false)
  late.resolve({ references: { match() { matched = true; return [] }, vocabulary: [] } })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(matched, false)
})

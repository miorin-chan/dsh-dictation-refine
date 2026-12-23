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
  const prefixes = referencePrefixes(phrase, {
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
  assert.deepEqual(referencePrefixes(phrase, empty), [])
  const [only] = referencePrefixes('An unknown name', { ...empty, vocabulary: [{ text: 'Atlas', source: workspace }] })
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
  const prefixes = referencePrefixes(text, { match: () => [huge, ...many], vocabulary: [] })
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
  const prefixes = referencePrefixes(phrase, { match, vocabulary: [...bad, ...vocabulary] })
  assert.equal(prefixes.length, 2)
  assert.deepEqual(JSON.parse(prefixes[1].split('\n')[1]), { vocabulary: ['A0', 'A1'] })
  assert.equal(referencePrefixes(phrase, { match, vocabulary: vocabulary.map(item => ({ ...item, source: workspace })) }).length, 8)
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

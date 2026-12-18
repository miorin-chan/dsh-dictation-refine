import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { bundledGlossary, currentSource, parseSource, prepareSource, updateSource } from '../lib/glossary-source.js'
import { mixedNames, reviewedAliases, speechAliases } from '../lib/glossary-zh.js'

const initial = bundledGlossary()
const license = await readFile(new URL('../licenses/case-police-MIT.txt', import.meta.url), 'utf8')
const aiLicense = await readFile(new URL('../licenses/lobe-icons-MIT.txt', import.meta.url), 'utf8')
const speechLicense = await readFile(new URL('../licenses/asr-polish-MIT.txt', import.meta.url), 'utf8')
const mixedLicense = await readFile(new URL('../licenses/wanxiang-CC-BY-4.0.txt', import.meta.url), 'utf8')
const controller = new AbortController()

test('offline dictionaries combine released names and normalize aliases without guessing common words', () => {
  const { rules, info } = prepareSource(initial)
  assert.deepEqual([info.count, info.speechCount, info.mixedCount], [845, 72, 101])
  const terms = new Map(rules.map(({ from, to }) => [from, to]))
  assert.equal(terms.size, rules.length)
  for (const name of ['GitHub', 'TypeScript', 'MLX', 'Claude Code', 'Qwen', 'DeepSeek', 'VS Code', 'ChatGPT']) {
    assert.equal(terms.get(name.toLowerCase()), name)
  }
  assert.equal(terms.get('vscode'), 'VS Code')
  assert.equal(terms.get('c加加'), 'C++')
  assert.equal(terms.get('给特哈布'), 'GitHub')
  assert.equal(terms.get('单元侧试'), '单元测试')
  assert.equal(terms.get('mac地址'), 'MAC地址')
  assert.equal(terms.get('mac版本'), 'Mac版本')
  for (const key of ['make', 'sync', 'pi', 'ip', 'ai', 'mac', 'go', 'pass', '刀客', '一部', '爱的', 'github仓库']) {
    assert.ok(!terms.has(key), key)
  }
})

test('two-source storage gains bundled Chinese data without downgrading saved English snapshots', () => {
  const { software, ai } = structuredClone(initial)
  software.version = '9.0.0'
  software.words.customtool = 'CustomTool'
  const saved = { software, ai }
  const parsed = parseSource(saved)
  assert.deepEqual(parsed, saved)
  const upgraded = currentSource(initial, parsed)
  assert.equal(upgraded.software, software)
  assert.equal(upgraded.speech, initial.speech)
  assert.equal(upgraded.mixed, initial.mixed)
  assert.deepEqual(prepareSource(saved), prepareSource(upgraded))
  assert.equal(prepareSource(upgraded).info.count, 846)
})

test('storage rejects malformed releases and changes to reviewed spellings before choosing versions', () => {
  assert.deepEqual(parseSource(initial), initial)
  const { software, ai, speech, mixed } = initial
  for (const invalid of [null, [], {}, { software }, { ai },
    { ...initial, software: { ...software, version: '../missing' } },
    { ...initial, software: { ...software, words: { ...software.words, custom: 3 } } },
    { ...initial, ai: { ...ai, titles: [...ai.titles, null] } },
    { ...initial, ai: { ...ai, titles: ai.titles.concat(new Array(1)) } },
    { ...initial, speech: { ...speech, aliases: { ...speech.aliases, 单元侧试: 'SQL' } } },
    { ...initial, mixed: { ...mixed, updatedAt: 'invalid' } }, { ...initial, mixed: null },
  ]) assert.throws(() => parseSource(invalid), { code: 'update' })
  assert.deepEqual(initial, bundledGlossary())
})

function corrections() {
  const entries = Object.entries(initial.speech.aliases).map(([variant, correct]) => ({
    category: '技术术语', confidence: 'high', variants: [variant], correct,
  }))
  return { version: 2, entries }
}

test('speech selection excludes guarded, contextual and ordinary words even when upstream suggests them', () => {
  const data = corrections()
  const extra = [
    { variants: ['数据解构'], correct: '数据结构' },
    { variants: ['数据及'], correct: '数据集', context: ['标注'] },
    { variants: ['给屋顶'], correct: 'Git', strong_context: ['提交'] },
    { variants: ['复查度'], correct: '复杂度', guards: { 复查度: '数' } },
    { variants: ['买色口'], correct: 'MySQL', left_guards: { 买色口: '红' } },
    { variants: ['过你和'], correct: '过拟合', ordinary_variants: ['过你和'] },
    { variants: ['一部', '掉试', 'PASS', 'a i', 'http://test'], correct: 'Python' },
    { variants: ['苏格拉低'], correct: '苏格拉底', category: '人名' },
  ]
  data.entries.push(...extra.map(item => ({ category: '技术术语', confidence: 'high', ...item })))
  assert.deepEqual(speechAliases(data), initial.speech.aliases)
  const aliases = { ...initial.speech.aliases, 单元测式: '单元测试', 一部电影: 'SQL', 新增词条: '全新词条' }
  const approved = reviewedAliases(aliases, initial.speech.aliases)
  assert.deepEqual(approved, { ...initial.speech.aliases, 单元测式: '单元测试' })
  assert.throws(() => speechAliases({ ...data, version: 3 }), { code: 'update' })
  const sample = data.entries[0]
  for (const entry of [null, { ...sample, guards: [] }, { ...sample, left_guards: null },
    { ...sample, context: 'text' }, { ...sample, high_variants: {} }, { ...sample, variants: [42] }]) {
    assert.throws(() => speechAliases({ ...data, entries: [...data.entries, entry] }), { code: 'update' })
  }
  assert.throws(() => reviewedAliases({ ...aliases, 单元侧试: 'SQL' }, initial.speech.aliases), { code: 'update' })
})

const mixedHeader = '---\nname: mixed\n...\n'
test('mixed dictionary uses only technical names from the first column, never keyboard codes or directives', () => {
  assert.deepEqual(mixedNames(mixedHeader + 'IP地址\tIPdiZhi\nIP地址\tIPother\nAI模型\taimoxing\nGithub仓库\tgithub\n其他\tAI模型\n'),
    ['IP地址', 'AI模型'])
  for (const bad of ['IP地址\tx', mixedHeader + '!include other', mixedHeader + 'AI模型\tx\tunexpected']) {
    assert.throws(() => mixedNames(bad), { code: 'update' })
  }
})

interface UpstreamOptions {
  same?: boolean
  version?: string
  speechVersion?: string
  expression?: string
  tag?: string
  preview?: boolean
  mixedLicense?: string
  speechLicense?: string
  license?: string
  text?: string
  data?: unknown
  term?: string
  error?: boolean
  oversize?: boolean
}

function upstream(options: UpstreamOptions = {}) {
  const trace: string[] = []
  const fetcher = async (url: string, init: RequestInit) => {
    trace.push(url)
    assert.equal(init.redirect, 'error')
    assert.equal(init.credentials, 'omit')
    assert.ok(!init.body)
    const { hostname, pathname } = new URL(url)
    if (hostname === 'pypi.org') {
      assert.equal(pathname, '/pypi/asr-polish/json')
      return Response.json({ info: { name: 'asr-polish', license_expression: options.expression ?? 'MIT',
        version: options.speechVersion ?? (options.same ? initial.speech.version : '9.2.1') } })
    }
    if (hostname === 'api.github.com') {
      assert.equal(pathname, '/repos/amzxyz/rime-wanxiang/releases/latest')
      return Response.json({ tag_name: options.tag ?? (options.same ? 'v' + initial.mixed.version : 'v99.2.1'),
        draft: false, prerelease: !!options.preview })
    }
    if (hostname === 'registry.npmjs.org') {
      const source = pathname.includes('icons') ? initial.ai : initial.software
      return Response.json({ version: options.version ?? '9.2.1', license: 'MIT', ...options.same && { version: source.version } })
    }
    assert.equal(hostname, 'raw.githubusercontent.com')
    if (pathname.startsWith('/amzxyz/rime-wanxiang/v99.2.1/')) {
      if (pathname.endsWith('/LICENSE')) return new Response(options.mixedLicense ?? mixedLicense)
      assert.ok(pathname.endsWith('/dicts/mixed.dict.yaml'))
      const names = [...initial.mixed.names, 'AI推理']
      return new Response(options.text ?? (mixedHeader + names.map(name => `${name}\tinput-code`).join('\n')))
    }
    assert.ok(pathname.includes('/v9.2.1/'))
    if (pathname.startsWith('/angus-hu-gzy/asr-polish/')) {
      if (pathname.endsWith('/LICENSE')) return new Response(options.speechLicense ?? speechLicense)
      assert.ok(pathname.endsWith('/asr_polish/data/corrections.json'))
      const data = corrections()
      data.entries.push({ category: '技术术语', confidence: 'high', correct: '单元测试', variants: ['单元测式'] })
      return Response.json(options.data ?? data)
    }
    if (pathname.endsWith('/LICENSE')) return new Response(options.license ?? (pathname.includes('lobe-icons') ? aiLicense : license))
    if (pathname.endsWith('/toc.json')) return Response.json([...initial.ai.titles, 'AddedAI'].map(title => ({ title })))
    if (options.error) throw new Error('offline')
    if (options.oversize) return new Response(' '.repeat(800000))
    const categories = ['abbreviates', 'brands', 'general', 'products', 'softwares']
    const file = pathname.split('/').at(-1)
    assert.ok(file)
    const index = categories.indexOf(file.split('.')[0])
    assert.ok(index >= 0)
    const words = { ...initial.software.words, mytool: options.term ?? 'MyTool' }
    return Response.json(Object.fromEntries(Object.entries(words).filter((_, i) => i % categories.length === index)))
  }
  return { fetcher, trace }
}

test('explicit refresh pins files, preserves newer snapshots and skips unchanged downloads', async () => {
  const { fetcher, trace } = upstream({ same: true })
  assert.equal(await updateSource(initial, controller.signal, fetcher), initial)
  assert.equal(trace.length, 4)
  const next = await updateSource(initial, controller.signal, upstream().fetcher)
  assert.equal(prepareSource(next).info.count, 849)
  assert.equal(next.speech.aliases['单元测式'], '单元测试')
  assert.ok(next.mixed.names.includes('AI推理'))
  assert.deepEqual(currentSource(initial, next), next)
  assert.deepEqual(currentSource(next, initial), next)
  assert.equal((await updateSource(next, controller.signal, fetcher)), next)
})

test('one Chinese source can advance alone, invalid releases cannot publish any part of a refresh', async () => {
  const single = upstream({ same: true, tag: 'v99.2.1' })
  const next = await updateSource(initial, controller.signal, single.fetcher)
  assert.equal(next.speech, initial.speech)
  assert.equal(next.mixed.version, '99.2.1')
  assert.equal(single.trace.length, 6)
  const truncated = corrections()
  truncated.entries.slice(0, 10).forEach(item => { item.variants = ['PASS'] })
  for (const options of [{ expression: 'GPL' }, { speechLicense: 'changed' }, { mixedLicense: 'changed' },
    { tag: 'v../foo' }, { preview: true }, { speechVersion: 'v9.2.1' }, { data: truncated },
    { text: mixedHeader + 'AI模型\tinput' }, { data: { version: 99 } }]) {
    await assert.rejects(updateSource(initial, controller.signal, upstream(options).fetcher), { code: 'update' })
    assert.deepEqual(initial, bundledGlossary())
  }
})

test('bad metadata, unsupported license, semantic rewrite or partial network failure retains the old release', async () => {
  for (const options of [{ version: '../../other' }, { license: 'changed' }, { term: 'Other' }, { term: 'My..Tool' }, { error: true }, { oversize: true }]) {
    await assert.rejects(updateSource(initial, controller.signal, upstream(options).fetcher), { code: 'update' })
    assert.deepEqual(initial, bundledGlossary())
  }
})

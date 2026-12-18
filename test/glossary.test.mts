import assert from 'node:assert/strict'
import test from 'node:test'
import { compileTerms, mergeTerms, termKey, validateTerms, TERM_LENGTH, TERM_LIMIT, TERM_WORDS,
  type Rule, type TermMatch } from '../lib/glossary.js'

const standard = (from: string) => ({ from, to: from })
const compile = (base: Rule[], global: Rule[] = [], workspace: Rule[] = []) => compileTerms(mergeTerms(base, global, workspace))
const pairs = (changes: TermMatch[]) => changes.map(({ from, to, preselect }) => [from, to, preselect])

test('keys fold ASCII case and horizontal whitespace without inventing or removing word breaks', () => {
  assert.equal(termKey('  VS\u3000\u00a0\t CoDe '), 'vs code')
  assert.notEqual(termKey('VSCode'), termKey('VS Code'))
  assert.equal(termKey('ÄÖß K ＡＢＣ ŒŒ 千问3'), 'ÄÖß K ＡＢＣ ŒŒ 千问3')
  assert.notEqual(termKey('Foo\nBar'), termKey('Foo Bar'))
})

test('literal technical names, aliases and masks survive validation without modifying caller data', () => {
  const rules = [
    ...['C++', 'C#', '.NET', 'Node.js', 'Socket.IO', 'MS-DOS', '1Password', '3DTiles', '302.AI', 'Wi-Fi',
      'DeepSeek Harness', 'Qwen3-ASR', '千问3', '绘画', 'Git', 'npm', 'SSH', 'Python 3.12'].map(standard),
    { from: 'notepad ++', to: 'Notepad++' }, { from: 'nextjs', to: 'Next.js' }, { from: 'VSCode', to: 'VS Code' },
    { from: '绘画作品', to: null }, { from: '  Deep   Seek  ', to: ' DeepSeek\u3000' },
  ]
  const copy = structuredClone(rules)
  const validated = validateTerms(rules)
  assert.deepEqual(rules, copy)
  assert.deepEqual(validated, [...rules.slice(0, -1), { from: 'Deep   Seek', to: 'DeepSeek' }])
  assert.deepEqual(validateTerms([]), [])
})

test('invalid input, nonliteral expressions, controls and command fragments fail on either side', () => {
  for (const rules of [null, 'GitHub', {}, [null], [123], [{}], [{ from: 'GitHub' }], new Array(1)]) {
    assert.throws(() => validateTerms(rules), { code: 'invalid' })
  }
  for (const bad of [undefined, false, 1, {}, /test/, '', '  ', '1234', '\u3000', '\tFoo', 'Foo\n', 'ab\rxy',
    'Foo\0', 'Foo\u2028Bar', 'Foo\u202e', 'X\u200bY', 'X\uFEFF', 'Foo.*', '(foo)', 'foo?', '[abc]', '$1',
    'a|b', 'a=b', '<b>', '/goal', '../src/file', '@org/package', 'https://example.test', 'x && y', 'a; b',
    'git push', 'npm install', 'node server.js', 'python3 something.py', 'sUdO\u3000rm', 'rm -rf', 'curl example.test',
    'a'.repeat(TERM_LENGTH + 1),
    'foo '.repeat(TERM_WORDS + 1)]) {
    for (const rule of [{ from: bad, to: null }, { from: 'Alias', to: bad }]) {
      assert.throws(() => validateTerms([rule]), { code: 'invalid' }, String(bad))
    }
  }
})

test('limits apply per personal layer and accept the maximum length, word count and row count', () => {
  const max = [standard('a'.repeat(TERM_LENGTH)), standard('foo '.repeat(TERM_WORDS).trim())]
  assert.deepEqual(validateTerms(max), max)
  assert.ok(TERM_LIMIT >= 500)
  const rules = Array.from({ length: TERM_LIMIT }, (_, index) => standard('Product' + index))
  assert.deepEqual(validateTerms(rules), rules)
  assert.throws(() => validateTerms([...rules, standard('Excess')]), { code: 'limit' })
})

test('duplicates and alias cycles use normalized keys, case changes and chains remain valid', () => {
  for (const to of [null, 'Studio', 'VS Code']) {
    assert.throws(() => validateTerms([standard('VS Code'), { from: 'vs   CODE', to }]), { code: 'duplicate' })
  }
  const chain = [{ from: 'One', to: 'TWO' }, { from: 'Two', to: 'Three Words' }]
  assert.throws(() => validateTerms([...chain, { from: 'three\u3000words', to: 'one' }]), { code: 'cycle' })
  const rules = [...chain, { from: 'three words', to: 'Three Words' }, standard('绘画')]
  assert.deepEqual(validateTerms(rules), rules)
})

test('workspace overrides global overrides base, including masks, without mutating inherited layers', () => {
  const base = [standard('GitHub'), standard('iOS'), standard('MLX'), standard('VS Code')]
  const global = [{ from: 'github', to: null }, { from: 'IOS', to: 'Ios' }, standard('绘画')]
  const workspace = [{ from: 'ios', to: 'IOS' }, { from: 'vs  code', to: null }, standard('Session')]
  assert.deepEqual(mergeTerms(base, global, workspace), [
    { from: 'github', to: null, source: 'global' }, { from: 'ios', to: 'IOS', source: 'workspace' },
    { ...standard('MLX'), source: 'base' }, { from: 'vs  code', to: null, source: 'workspace' },
    { ...standard('绘画'), source: 'global' }, { ...standard('Session'), source: 'workspace' },
  ])
  const index = compile(base, global, workspace)
  assert.ok(index.has(' GitHub '))
  assert.ok(index.has('VS\u3000Code'))
  assert.ok(index.has('绘画'))
  assert.equal(index.has('VSCode'), false)
  assert.deepEqual(index.match('github vs code 绘画'), [])
  assert.deepEqual(pairs(index.match('ios')), [['ios', 'IOS', true]])
  assert.deepEqual(pairs(compile(base, global).match('ios github')), [['ios', 'Ios', true]])
  assert.deepEqual(pairs(compile(base).match('ios github')), [['ios', 'iOS', true], ['github', 'GitHub', true]])
  const ambiguous = [standard('iOS'), standard('IOS')]
  assert.deepEqual(compile(base, ambiguous).match('ios'), [])
  assert.deepEqual(pairs(compile(base, ambiguous, workspace).match('ios')), [['ios', 'IOS', true]])
})

test('each occurrence points to the actual UTF-16 span and winning source in the original draft', () => {
  const index = compile([standard('GitHub')], [standard('MLX')], [{ from: '深度求索', to: 'DeepSeek' }])
  const draft = '🎤看github和GITHUB，用mlx处理深度求索。'
  assert.deepEqual(index.match(draft), [
    { start: 3, end: 9, from: 'github', to: 'GitHub', source: 'base', preselect: true },
    { start: 10, end: 16, from: 'GITHUB', to: 'GitHub', source: 'base', preselect: true },
    { start: 18, end: 21, from: 'mlx', to: 'MLX', source: 'global', preselect: true },
    { start: 23, end: 27, from: '深度求索', to: 'DeepSeek', source: 'workspace', preselect: false },
  ])
  for (const change of index.match(draft)) assert.equal(draft.slice(change.start, change.end), change.from)
  assert.deepEqual(index.match('github深度求索mlx').map(change => change.from), ['github', '深度求索', 'mlx'])
  assert.deepEqual(index.match('GitHub 和 MLX'), [])
})

test('only a case change is preselected and every space in a standard spelling stays in place', () => {
  const index = compile([standard('VS Code'), standard('DeepSeek Harness'),
    { from: 'VSCode', to: 'VS Code' }, { from: 'Deep Seek Harness', to: 'DeepSeek Harness' }])
  assert.deepEqual(pairs(index.match('vs  code、DeepSeek\u3000\u00a0harness、VSCode、deep   SEEK harness')), [
    ['vs  code', 'VS  Code', true], ['DeepSeek\u3000\u00a0harness', 'DeepSeek\u3000\u00a0Harness', true],
    ['VSCode', 'VS Code', false], ['deep   SEEK harness', 'DeepSeek Harness', false],
  ])
  assert.deepEqual(index.match('VS\tCode 与 DeepSeek  Harness 和 DeepSeekHarness'), [])
  assert.deepEqual(compile([standard('DeepSeek')]).match('Deep Seek'), [])
})

test('longest phrase wins, including correct or masked phrases that protect shorter matches', () => {
  const index = compile([
    { from: 'Deep Seek', to: 'DeepSeek' }, { from: 'Deep Seek Harness', to: 'DSH' },
    { from: 'Seek Harness', to: 'SH' }, { from: 'Harness', to: 'Tool' },
    standard('DeepSeek Harness'), { from: 'Other Harness', to: null },
  ])
  assert.deepEqual(pairs(index.match('Deep Seek Harness 和 Deep Seek，接着 Harness。')), [
    ['Deep Seek Harness', 'DSH', false], ['Deep Seek', 'DeepSeek', false], ['Harness', 'Tool', false],
  ])
  assert.deepEqual(index.match('DeepSeek Harness 和 Other Harness'), [])
  assert.deepEqual(pairs(index.match('deepseek harness')), [['deepseek harness', 'DeepSeek Harness', true]])
})

test('a canonical alias target protects inner words unless the whole input has an explicit definition', () => {
  const rules = [{ from: 'DSH', to: 'DeepSeek Harness' }, { from: 'Harness', to: 'Tool' }]
  const index = compile(rules)
  assert.equal(index.has('DeepSeek Harness'), false)
  assert.deepEqual(index.match('DeepSeek Harness'), [])
  const rename = { from: 'DeepSeek Harness', to: 'New App' }
  for (const ordered of [[...rules, rename], [rename, ...rules]]) {
    assert.deepEqual(pairs(compile(ordered).match('DSH 和 DeepSeek Harness')), [
      ['DSH', 'DeepSeek Harness', false], ['DeepSeek Harness', 'New App', false],
    ])
  }
})

test('no inference from Chinese pronunciation and no recursive rewrites or cross-layer cycles', () => {
  assert.deepEqual(compile([standard('会话')]).match('把当前绘画移到侧边栏'), [])
  const global = [{ from: '绘画', to: '会话' }, { from: '会话', to: '对话' }]
  assert.deepEqual(pairs(compile([], global).match('绘画和会话')), [['绘画', '会话', false], ['会话', '对话', false]])
  const cycle = compile([], global, [{ from: '对话', to: '绘画' }])
  assert.deepEqual(cycle.match('绘画和会话和对话'), [])
  assert.ok(cycle.has('绘画'))
  assert.deepEqual(compile([], global, [standard('绘画')]).match('保留绘画'), [])
})

test('complete technical spellings support punctuation and digits while ignoring similar substrings', () => {
  const index = compile([...['C++', 'C#', '.NET', 'Node.js', 'Qwen3-ASR', '1Password', 'Wi-Fi', 'Socket.IO'].map(standard),
    { from: 'notepad ++', to: 'Notepad++' }, { from: 'nextjs', to: 'Next.js' }])
  assert.deepEqual(pairs(index.match('c++，c#、.net 和 node.js。qwen3-asr 1password wi-fi socket.io notepad ++ nextjs.')), [
    ['c++', 'C++', true], ['c#', 'C#', true], ['.net', '.NET', true], ['node.js', 'Node.js', true],
    ['qwen3-asr', 'Qwen3-ASR', true], ['1password', '1Password', true], ['wi-fi', 'Wi-Fi', true],
    ['socket.io', 'Socket.IO', true], ['notepad ++', 'Notepad++', false], ['nextjs', 'Next.js', false],
  ])
  assert.deepEqual(index.match('c+++ c#x site.net node.js.org wi-fi-client x1password socket.io/foo'), [])
})

test('skip identifiers, code, URL, email, package, path and symbol fragments but retain ordinary punctuation', () => {
  const index = compile(['GitHub', 'MLX', 'HTTP', 'HTTPS', 'Rust'].map(standard))
  for (const draft of [
    'githubActions', 'mygithub', '2github', 'github2', 'mlx_core', 'égithub', 'githubé', 'github\u0301',
    'org-github', 'github-cli', 'github.com', 'www.github.io', 'github:token', 'org:github', 'github@v2',
    'https://github.com/org/中文github?q=github', 'http://github', 'me@github.com', '@org/github', '@github',
    './github', 'C:\\tools\\github', '文件/测试github', '@org/我的github', 'github/file', 'github.js', 'github#1',
    'github+x', '$github', 'github++',
    'github()', 'call(github)', 'obj.github', 'github[1]', 'github?.id', 'github::rust', 'github=value',
    '`github`', '`use github for rust`', '```let github = rust```', 'const github = rust', 'github + rust',
  ]) assert.deepEqual(index.match(draft), [], draft)
  assert.deepEqual(index.match('看github，mlx好。Use (github) or rust.').map(change => change.from), ['github', 'mlx', 'github', 'rust'])
})

test('a compiled index supports thousands of public entries and is independent of later edits', () => {
  const rules = Array.from({ length: 6000 }, (_, i) => ({ ...standard('Tool' + i), source: 'base' as const }))
  const index = compileTerms(rules)
  rules[5999].to = 'Changed'
  rules.length = 0
  assert.deepEqual(pairs(index.match('tool5999 tool0 tool6000')), [['tool5999', 'Tool5999', true], ['tool0', 'Tool0', true]])
  assert.ok(index.has('TOOL5999'))
  assert.equal(index.has('TOOL6000'), false)
})

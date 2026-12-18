import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { WorkspaceView } from '@deepseek-ai/dsh-api-workspace-controller/client'
import type { DraftAttachmentId, InputActions } from '@deepseek-ai/dsh-client-ui-conversation/client'
import { applyTerms, initialChoices, replaceDraft, reviewPlan, reviewResult } from '../lib/draft.js'
import { compileTerms, mergeTerms, validateTerms } from '../lib/glossary.js'
import type { Rule } from '../lib/glossary.js'
import { bundledGlossary, prepareSource } from '../lib/glossary-source.js'
import { sessionWorkspace, verifyGlossary } from '../lib/glossary-client.js'

const { rules } = prepareSource(bundledGlossary())
const index = (global: Rule[] = [], local: Rule[] = []) => compileTerms(mergeTerms(rules, validateTerms(global), validateTerms(local)))
const term = (from: string, to: string | null): Rule => ({ from, to })
const base = index()
const suggested = (text: string, source = base, topic: Parameters<typeof reviewPlan>[1] = '') => reviewPlan(text, topic, source)

test('every bundled input can be individually muted, including punctuated aliases', () => {
  const muted = rules.map(({ from }) => term(from, null))
  assert.equal(validateTerms(muted).length, rules.length)
  assert.equal(index(muted).match('github vscode deepseek mlx chatgpt').length, 0)
})

test('each Chinese mishearing is opt-in and the same alias can be corrected just once', () => {
  const aliases = Object.entries(bundledGlossary().speech.aliases)
  for (const [input, target] of aliases) {
    const draft = `${input}，${input}。`
    const plan = suggested(draft)
    const { revised, terms } = reviewResult(plan, initialChoices(plan.choices))
    assert.deepEqual(terms.map(t => [t.from, t.to, t.preselect]), [[input, target, false], [input, target, false]], input)
    assert.equal(applyTerms(revised, terms, [terms[1].id]), `${input}，${target}。`)
  }
  assert.deepEqual(suggested('先用 C 加加写一个单元侧试。').terms.map(t => [t.to, t.preselect]),
    [['C++', false], ['单元测试', false]])
  const muted = index([], [term('c加加', null), term('单元侧试', null)])
  assert.deepEqual(suggested('C 加加写个单元侧试。', muted).terms, [])
})

test('mixed technical phrases preserve spacing and distinguish commands, names and ordinary words', () => {
  const draft = '检查ip　 地址、MAC地址和mac版本，再试go 语言与ai模型。'
  const { terms, revised } = reviewResult(suggested(draft), [])
  assert.equal(applyTerms(revised, terms, terms.filter(t => t.preselect).map(t => t.id)),
    '检查IP　 地址、MAC地址和Mac版本，再试Go 语言与AI模型。')
  assert.deepEqual(suggested('检查git提交、python脚本、docker镜像和ssh公钥。').terms.map(t => t.to),
    ['Git提交', 'Python脚本', 'Docker镜像', 'SSH'])
  assert.deepEqual(suggested('在聊天里讨论ai 绘画。').choices, [])
  for (const input of ['go to the store', 'ai ip ui go mac tab', 'myip地址 ip_v2地址', 'git push ip地址', 'python 脚本和ip地址',
    'docker run ai模型', 'ssh user@host', 'git提交 --help ai模型', '“给特哈布”', '路径 /tmp/ai模型', '请保持原样的单元侧试',
    '给屋顶加瓦，去爪哇岛。', '一部电影里的刀客', '统计数据及分析报告', '写一个数据解构示例。', '关掉试试看。',
    '去掉试用版的水印。', '这个角色考虑周到。', '简易步骤', '拍森林的照片', '优质的服务气氛', '颜色考试', '主推礼物', '分布市场']) {
    assert.deepEqual(suggested(input).terms, [], input)
  }
})

test('catalogue phrases and implicit targets yield to overlapping personal terms, masks and explicit spacing', () => {
  const local = index([term('ip', null), term('ai', 'Ai')], [term('测试用例', 'Test Case')])
  const plan = suggested('ip地址，ip 地址，ai模型，单元测试用例。', local)
  assert.deepEqual(plan.terms.map(t => [t.from, t.to, t.source]), [['ai', 'Ai', 'global'], ['测试用例', 'Test Case', 'workspace']])
  assert.deepEqual(suggested('ip地址栏', index([term('地址栏', 'Address Bar')])).terms.map(t => t.to), ['Address Bar'])
  const explicit = index([term('ai模型', null)], [term('ai 模型', '人工智能模型')])
  assert.deepEqual(suggested('ai 模型和ai模型', explicit).terms.map(t => t.to), ['人工智能模型'])
  const names = ['mac', 'win', 'pc', 'web', 'android', 'windows']
  const muted = index(names.map(name => term(name + '版本', null)))
  for (const name of names) assert.deepEqual(suggested(`${name}版本和${name} 版本`, muted).terms, [], name)
  const own = index([], [term('mac版本', 'MAC版本')])
  assert.deepEqual(suggested('mac\t版本、mac版本。', own).terms.map(t => t.to), ['MAC\t版本', 'MAC版本'])
})

test('glossary alone opens review, assigns sources and supports a subset of exact occurrences', () => {
  const view = suggested('github')
  assert.deepEqual(view.choices, [])
  assert.equal(view.terms[0].to, 'GitHub')
  const draft = '🎙把 github 和 github 交给深度求索。再试 vscode、session 和 mlx。'
  const plan = suggested(draft, index([term('深度求索', 'DeepSeek')], [term('session', 'Session'), term('mlx', null)]))
  const { revised, terms } = reviewResult(plan, [])
  assert.deepEqual(terms.map(x => [x.from, x.source, x.preselect]), [
    ['github', 'base', true], ['github', 'base', true], ['深度求索', 'global', false],
    ['vscode', 'base', false], ['session', 'workspace', true],
  ])
  assert.equal(applyTerms(revised, terms, [terms[1].id, terms[2].id, terms[4].id]),
    '🎙把 github 和 GitHub 交给DeepSeek。再试 vscode、Session 和 mlx。')
  assert.equal(applyTerms(revised, terms, []), draft)
  assert.equal(suggested('session').terms.length, 0)
})

test('safe draft guards, exact product spellings and ordinary review without a dictionary', () => {
  const source = index([term('c#', 'C#')])
  const empty = suggested('', source)
  assert.deepEqual(empty.choices, [])
  assert.deepEqual(reviewResult(empty, []), { revised: '', terms: [] })
  assert.deepEqual(suggested('x'.repeat(4089) + ' github', source).terms.map(t => t.to), ['GitHub'])
  for (const value of ['“github”', '代码 github', '/github', '`github`', 'git add github', 'node github', 'node.js --version github',
    'github\nmlx', '引用 github', 'https://github.com', 'x'.repeat(4090) + ' github', 'x'.repeat(4091) + ' github', 'github\ufffc']) {
    assert.deepEqual(suggested(value, source).terms, [], value)
  }
  assert.deepEqual(suggested('比较 node.js 与 c#。', source).terms.map(x => x.to), ['Node.js', 'C#'])
  const plain = reviewPlan('呃，先看 github。', '', undefined)
  assert.equal(reviewResult(plain, initialChoices(plain.choices)).revised, '先看 github。')
  assert.deepEqual(plain.terms, [])
})

test('an unavailable glossary suppresses ambiguous homophones but keeps independent suggestions', () => {
  assert.deepEqual(reviewPlan('呃，把当前绘画移到侧边栏。', '').choices, ['cleanup'])
  assert.deepEqual(reviewPlan('重命名绘画。', 'chat').choices, [])
  assert.deepEqual(suggested('重命名绘画。', base, 'chat').choices, ['recent'])
  assert.deepEqual(reviewPlan('周三，不对，周五。', '').choices, ['repair'])
})

test('drawing aliases require chat context, never duplicate the built-in suggestion and can be protected', () => {
  const custom = index([term('绘画', '会话')])
  const text = '把当前绘画移到侧边栏。'
  assert.deepEqual(suggested(text).choices, ['session'])
  assert.deepEqual(suggested(text, custom).choices, [])
  assert.deepEqual(suggested(text, custom).terms.map(t => [t.to, t.preselect]), [['会话', false]])
  assert.equal(suggested('把绘画和绘画都移到侧边栏。', custom).terms.length, 2)
  assert.equal(suggested(text, custom, 'art').terms.length, 0)
  assert.deepEqual(suggested(text, index([term('当前绘画', '当前绘画')])).choices, [])
  for (const phrase of ['绘画作品在侧边栏。', '帮我准备绘画。', '聊天里修改绘画用的画笔。']) {
    assert.deepEqual(suggested(phrase, custom).terms, [])
  }
  for (const local of [term('绘画', null), term('绘画', '绘画')]) {
    const view = suggested(text, index([term('绘画', '会话')], [local]))
    assert.deepEqual([view.terms, view.choices], [[], []])
  }
})

test('cleanup does not move consent onto a new match after a correction or joined initials', () => {
  const source = index([term('香蕉', 'Banana'), term('DSH', 'DeepSeek Harness')])
  const draft = '请使用苹果。香蕉是另一种。刚才说的苹果改成香蕉。'
  const plan = suggested(draft, source)
  const { revised, terms } = reviewResult(plan, plan.choices)
  assert.equal(revised, '请使用香蕉。香蕉是另一种。')
  assert.deepEqual(terms.map(t => [t.start, t.id]), [[6, 6]])
  assert.equal(applyTerms(revised, terms, [draft.indexOf('香蕉')]), '请使用香蕉。Banana是另一种。')
  assert.equal(applyTerms(revised, terms, [draft.lastIndexOf('香蕉')]), revised)
  const spaced = suggested('呃，看看 D S H 和 DSH、github。', source)
  const next = reviewResult(spaced, initialChoices(spaced.choices))
  assert.deepEqual(next.terms.map(t => [t.from, t.id]), [['DSH', spaced.draft.indexOf('DSH')], ['github', spaced.draft.indexOf('github')]])
  assert.equal(applyTerms(next.revised, next.terms, next.terms.map(t => t.id)), '看看 DSH 和 DeepSeek Harness、GitHub。')
  const tabs = suggested('github\t呃\t香蕉', source)
  assert.deepEqual(reviewResult(tabs, tabs.choices).terms.map(t => t.from), ['github', '香蕉'])
})

test('only session, scope and version go to the final check, stale drafts are left untouched, undo is one insertion', async () => {
  type Insertion = Parameters<InputActions['insertText']>
  const state: Parameters<typeof replaceDraft>[1] = { phase: 'plain', occurrences: [], draftRev: 12, draft: '请看 github 和 qwen。' }
  const sessionId = 'sa' as WorkspaceView['sessionIds'][number]
  const workspaceId = 'a' as WorkspaceView['workspaceId']
  const details = { sessionId, version: 'v1', workspaceId }
  const scope = { ...details, index: base, draft: state.draft }
  assert.equal(sessionWorkspace({ items: [{ workspaceId, sessionIds: [sessionId] }] }, 'sa'), 'a')
  assert.equal(sessionWorkspace({ items: [] }, 'sa'), null)
  const old = async (body: unknown) => {
    assert.deepEqual(body, { action: 'check', ...details })
    return { ...details, version: 'v2' }
  }
  await assert.rejects(verifyGlossary(scope, old), /changed/)
  await assert.rejects(verifyGlossary(scope, async () => ({ ...details, workspaceId: 'b' })), /changed/)
  await verifyGlossary(scope, async () => details)
  const plan = suggested(state.draft), { revised, terms } = reviewResult(plan, [])
  const result = applyTerms(revised, terms, terms.map(t => t.id))
  const writes: Insertion[] = []
  let draftRev = 13
  const actions = {
    captureInsertion: () => ({ start: 0, end: 0, draftRev }),
    insertText: (...args: Insertion) => { writes.push(args); draftRev++; return true },
  }
  assert.equal(replaceDraft(actions, state, result), false)
  draftRev = 12
  assert.equal(replaceDraft(actions, { ...state, attachmentIds: ['photo' as DraftAttachmentId] }, result), false)
  assert.equal(replaceDraft(actions, state, result), true)
  const edited = { ...state, draftRev, draft: result }
  assert.equal(replaceDraft(actions, edited, state.draft, true), true)
  assert.equal(replaceDraft(actions, edited, state.draft, true), false)
  assert.deepEqual(writes, [[result, { start: 0, end: state.draft.length, draftRev: 12 }], [state.draft, { start: 0, end: result.length, draftRev: 13 }]])
})

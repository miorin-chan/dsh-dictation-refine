import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createDictationTracker, type Candidate } from '../lib/dictation-tracker.js'

function raw(text: string, edits: Candidate['edits'] = []): Candidate {
  return { text, source: 'raw', edits, restored: [] }
}

function polished(text: string, restored: Candidate['restored'] = [], edits: Candidate['edits'] = []): Candidate {
  return { text, source: 'polished', edits, restored }
}

function recording(text: string, original = text) {
  const tracker = createDictationTracker()
  tracker.insert(0, 0, text, original, text !== original)
  tracker.sync(text)
  return tracker
}

test('typing, selection-only polish, and unconfirmed recognition never create a recording', () => {
  const t = createDictationTracker()
  t.sync('别提交')
  t.replace(0, 3, '先别提交', 'polish')
  t.sync('先别提交')
  assert.deepEqual(t.finish('先别提交'), [])
  t.insert(0, 0, '未落盘', '未落盘', false)
  t.sync('未落盘也不能收集')
  assert.deepEqual(t.finish('未落盘也不能收集'), [])
})

test('tracks multiple sources in document order through selection replacement and edits around them', () => {
  const t = createDictationTracker()
  t.sync('开头替换结尾')
  t.insert(2, 4, '查看会话。', '查看绘画。', true)
  t.sync('开头查看会话。结尾')
  t.sync('另写开头查看会话。结尾')
  t.insert(2, 2, '先检查。', '先检查。', false)
  t.sync('另写先检查。开头查看会话。结尾')
  t.sync('另写先检查。开头查看绘画。结尾')
  t.sync('另写先检查。开头查看绘画。结尾又补一句。')
  assert.deepEqual(t.finish('另写先检查。开头查看绘画。结尾又补一句。'), [
    raw('先检查。'), polished('查看绘画。', [], [[2, 4]]),
  ])
})

test('excludes typed additions at either edge even when batched', () => {
  for (const steps of [['前文原话', '前文原话后文'], ['前文原话后文']]) {
    const t = recording('原话')
    for (const step of steps) t.sync(step)
    assert.deepEqual(t.finish(steps.at(-1)!), [raw('原话')])
  }
  const t = recording('小明')
  t.sync('请看小明说明')
  assert.deepEqual(t.finish('请看小明说明'), [raw('小明')])
})

test('adjacent recordings can be polished together, switched locally, then edited', () => {
  const t = recording('查看绘画。')
  t.insert(5, 5, '先别提交。', '先别提交。', false)
  t.sync('查看绘画。先别提交。')
  t.replace(0, 10, '查看会话。先提交。', 'polish')
  t.sync('查看会话。先提交。')
  t.replace(0, 9, '查看绘画。先提交。', 'toggle')
  t.sync('查看绘画。先提交。')
  t.sync('请查看绘画。先提交。')
  t.sync('请仔细查看绘画。先提交。')
  t.sync('请仔细查看绘画。先不提交。')
  assert.deepEqual(t.finish('请仔细查看绘画。先不提交。'), [
    polished('查看绘画。', [[2, 4]]), polished('先不提交。', [], [[1, 2]]),
  ])
})

test('continuous automatic dictation retains an earlier switch while switching a later recording', () => {
  const t = recording('先提交。', '先别提交。')
  t.replace(0, 4, '先别提交。', 'toggle')
  t.sync('先别提交。')
  t.insert(5, 5, '再检查。', '再做检查。', true)
  t.sync('先别提交。再检查。')
  t.replace(0, 9, '先别提交。再做检查。', 'toggle')
  t.sync('先别提交。再做检查。')
  assert.deepEqual(t.finish('先别提交。再做检查。'), [
    polished('先别提交。', [[1, 2]]), polished('再做检查。', [[1, 2]]),
  ])
})

test('only the second occurrence is restored, and manual edits shift its UTF-16 offsets', () => {
  const t = recording('会话和会话', '绘画和绘画')
  t.replace(0, 5, '会话和绘画', 'toggle')
  t.sync('会话和绘画')
  t.sync('会话😀和绘画')
  assert.deepEqual(t.finish('会话😀和绘画'), [polished('会话😀和绘画', [[5, 7]], [[2, 4]])])
})

test('a combined review switch preserves an adjacent raw recording and handles a word-only redo', () => {
  for (const redo of [false, true]) {
    const t = recording('前一句。')
    t.insert(4, 4, '查看会话。', '查看绘画。', true)
    t.sync('前一句。查看会话。')
    t.replace(0, 9, '前一句。查看绘画。', 'toggle')
    t.sync('前一句。查看绘画。')
    if (redo) {
      t.replace(6, 8, '会话', 'toggle')
      t.sync('前一句。查看会话。')
      assert.deepEqual(t.finish('前一句。查看会话。'), [raw('前一句。'), polished('查看会话。')])
    } else {
      assert.deepEqual(t.finish('前一句。查看绘画。'), [raw('前一句。'), polished('查看绘画。', [[2, 4]])])
    }
  }
})

test('review redo and manual undo erase their respective preference signals', () => {
  const t = recording('查看会话', '查看绘画')
  t.replace(0, 4, '查看绘画', 'toggle')
  t.sync('查看绘画')
  t.replace(0, 4, '查看会话', 'toggle')
  t.sync('查看会话')
  t.sync('查看窗口')
  t.sync('查看会话')
  assert.deepEqual(t.finish('查看会话'), [polished('查看会话')])
})

test('native undo after a review switch removes both edit and restore signals', () => {
  const t = recording('会话', '绘画')
  t.replace(0, 2, '绘画', 'toggle')
  t.sync('绘画')
  t.sync('会话')
  assert.deepEqual(t.finish('会话'), [polished('会话')])
})

test('an intermediate review step and an overwritten switch do not count as restoration', () => {
  for (const reviewed of ['查看绘画', '查看窗口']) {
    const t = recording('查看会话', '查看绘画')
    t.replace(0, 4, reviewed, 'toggle')
    t.sync(reviewed)
    t.sync('查看图片')
    assert.deepEqual(t.finish('查看图片'), [polished('查看图片', [], [[2, 4]])])
  }
})

test('reverting an added word produces a zero-width restoration', () => {
  const t = recording('先别提交。', '先提交。')
  t.replace(0, 5, '先提交。', 'toggle')
  t.sync('先提交。')
  assert.deepEqual(t.finish('先提交。'), [polished('先提交。', [[1, 1]])])
})

test('tracks replacements and deletions on the first and last characters, including undo', () => {
  const cases: [string, Candidate['edits']][] = [
    ['再检查下', [[0, 1]]], ['先检查好', [[3, 4]]], ['检查下', [[0, 0]]], ['先检查', [[3, 3]]],
  ]
  for (const [text, edits] of cases) {
    const t = recording('先检查下')
    t.sync(text)
    assert.deepEqual(t.finish(text), [raw(text, edits)])
    const undo = recording('先检查下')
    undo.sync(text)
    undo.sync('先检查下')
    assert.deepEqual(undo.finish('先检查下'), [raw('先检查下')])
  }
})

test('manual return to the exact two-character original remains a manual edit', () => {
  const t = recording('会话', '绘画')
  t.sync('绘画')
  assert.deepEqual(t.finish('绘画'), [polished('绘画', [], [[0, 2]])])
})

test('mixed selection polish does not claim a typed gap or the replacement', () => {
  const t = recording('甲方')
  t.sync('甲方手写')
  t.insert(4, 4, '乙方', '乙方', false)
  t.sync('甲方手写乙方')
  t.replace(0, 6, '整段替换', 'polish')
  t.sync('整段替换')
  assert.deepEqual(t.finish('整段替换'), [])
})

test('unrelated selection polish shifts an unaffected recording without claiming it', () => {
  const t = recording('先别提交。')
  t.sync('前文先别提交。')
  t.replace(0, 2, '别的前文', 'polish')
  t.sync('别的前文先别提交。')
  assert.deepEqual(t.finish('别的前文先别提交。'), [raw('先别提交。')])
})

test('ambiguous duplicate insertion/deletion, pasted paragraphs, and large rewrites fail closed', () => {
  for (const next of ['检查原文检查原文', '检查\n手写原文', '检查很长很长的一段粘贴文字原文', '完全不同的内容']) {
    const t = recording('检查原文')
    t.sync(next)
    assert.deepEqual(t.finish(next), [])
  }
  const t = createDictationTracker()
  t.sync('相同')
  t.insert(2, 2, '相同', '相同', false)
  t.sync('相同相同')
  t.sync('相同')
  assert.deepEqual(t.finish('相同'), [])
})

test('incremental rewrites and entirely typed sentences within a recording do not become examples', () => {
  const t = recording('查看文本')
  for (const text of ['其看文本', '其他文本', '其他内本', '其他内容']) t.sync(text)
  assert.deepEqual(t.finish('其他内容'), [])
  const mixed = recording('第一句。第二句。')
  mixed.sync('第一句。手写补充。第二句。')
  assert.deepEqual(mixed.finish('第一句。手写补充。第二句。'), [raw('第一句。'), raw('第二句。')])
})

test('undoing insertion, clearing, and a different sent draft prevent reuse', () => {
  const t = recording('已删除')
  t.sync('')
  t.sync('已删除')
  assert.deepEqual(t.finish('已删除'), [])
  const cleared = recording('已清空')
  cleared.clear()
  assert.deepEqual(cleared.finish('已清空'), [])
  const stale = recording('旧草稿')
  assert.deepEqual(stale.finish('新草稿'), [])
  assert.deepEqual(stale.finish('旧草稿'), [])
})

test('submission may confirm a pending write once and trim exterior whitespace', () => {
  const t = createDictationTracker()
  t.insert(0, 0, '  最新内容。\n', '  最新内容。\n', false)
  t.sync('')
  assert.deepEqual(t.finish('最新内容。'), [raw('最新内容。')])
  assert.deepEqual(t.finish('最新内容。'), [])
})

test('a surviving review switch after a manual edit keeps both the edit and restoration signals', () => {
  const t = recording('把会话作品发到当前会话里。', '把绘画作品发到当前绘画里。')
  t.sync('把这个作品发到当前会话里。')
  const restored = '把这个作品发到当前绘画里。'
  t.replace(0, restored.length, restored, 'toggle')
  t.sync(restored)
  assert.deepEqual(t.finish(restored), [polished(restored, [[9, 11]], [[1, 3]])])

  const again = recording('把会话作品发到当前会话里。', '把绘画作品发到当前绘画里。')
  again.sync('把这个作品发到当前会话里。')
  const back = '把这个作品发到当前绘画里。'
  again.replace(0, back.length, back, 'toggle')
  again.sync(back)
  const delivered = '把这个作品发到当前会话里。'
  again.replace(0, delivered.length, delivered, 'toggle')
  again.sync(delivered)
  assert.deepEqual(again.finish(delivered), [polished(delivered, [], [[1, 3]])])
})

test('a stale, fractional or surrogate-splitting range cannot authorize a system change', () => {
  for (const [start, end] of [[0, 20], [-1, 2], [0.5, 2], [2, 1], [1, 2]]) {
    const t = recording('😀会话', '😀绘画')
    t.replace(start, end, '😀绘画', 'toggle')
    t.sync('😀绘画')
    assert.deepEqual(t.finish('😀绘画'), [])
  }
})

test('trims each sentence and preserves surrogate pairs in ranges', () => {
  const t = recording(' 前一句。\n  看😀这里！  Next one. Last one. ')
  t.sync(' 前一句。\n  看😁这里！  Next one. Last one. ')
  assert.deepEqual(t.finish('前一句。\n  看😁这里！  Next one. Last one.'), [
    raw('前一句。'), raw('看😁这里！', [[1, 3]]), raw('Next one.'), raw('Last one.'),
  ])
})

test('filters commands, sensitive content, URLs, code and malformed text', () => {
  for (const text of [' /help 先看看', '密码是示例', 'api_key: example', '看 https://example.org', '邮箱 a@example.org',
    '号码 12345678', 'const a = 1', '```ts\n一段示例\n```', '试一下 `ls`', '看\uFFFC这里', '示例\ud800', '不收\t控制符']) {
    assert.deepEqual(recording(text).finish(text), [], text)
  }
  const t = recording('一句话')
  t.sync('/command 一句话')
  assert.deepEqual(t.finish('/command 一句话'), [])
})

test('limits complete sentences to 96 code points and batches to 24', () => {
  const limit = '字' + '😀'.repeat(94) + '。'
  const text = limit + '字' + limit + '后一句。'
  assert.deepEqual(recording(text).finish(text), [raw(limit), raw('后一句。')])
  const lines = Array.from({ length: 25 }, (_, i) => `第${i}句。`)
  assert.deepEqual(recording(lines.join('')).finish(lines.join('')), lines.slice(0, 24).map(s => raw(s)))
})

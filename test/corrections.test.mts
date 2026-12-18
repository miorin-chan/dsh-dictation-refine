import assert from 'node:assert/strict'
import test from 'node:test'
import { cleanTranscript } from '../lib/cleanup.js'
import { draftSuggestions, initialChoices, reviseDraft, toggleSuggestion } from '../lib/draft.js'
import { corrections } from '../lib/corrections.js'

// Punctuation here is the actual output of the local 0.6B recognizer on two
// synthesized recordings. A sentence break may fall *inside* a correction.
test('two separate corrections in a long draft are independently opt-in and applied against the original offsets', () => {
  const draft = '先检查一下设置，把会议改到周三。不对，应该是周五。时间不变。先提交。不对，先别提交，等我确认。'
  const choices = draftSuggestions(draft)
  assert.equal(choices.length, 2)
  assert.deepEqual(initialChoices(choices), [])
  assert.equal(cleanTranscript(draft), draft)
  assert.equal(reviseDraft(draft, [choices[0]]), '先检查一下设置，把会议改到周五。时间不变。先提交。不对，先别提交，等我确认。')
  assert.equal(reviseDraft(draft, [choices[1]]), '先检查一下设置，把会议改到周三。不对，应该是周五。时间不变。先别提交，等我确认。')
  assert.equal(reviseDraft(draft, [...choices].reverse()), '先检查一下设置，把会议改到周五。时间不变。先别提交，等我确认。')
  assert.deepEqual(corrections(draft).map(item => [item.from, item.to]), [['周三', '周五'], ['先提交', '先别提交']])
  const partial = reviseDraft(draft, [choices[0]])
  const remaining = draftSuggestions(partial)
  assert.equal(remaining.length, 1)
  assert.equal(reviseDraft(partial, remaining), reviseDraft(draft, choices))
  const again = '把超时改成十五秒。哦，不，改成五十秒。用千问识别。啊，不，用云端识别。'
  assert.equal(reviseDraft(again, draftSuggestions(again)), '把超时改成五十秒。用云端识别。')
})

test('correct only the withdrawn part and keep the surrounding request, names and conditions', () => {
  for (const [draft, expected] of [
    ['先检查日志。先提交，不对，先别提交，等我说可以再提交。', '先检查日志。先别提交，等我说可以再提交。'],
    ['先删除旧文件，哦不，先别删除旧文件，等我回复。', '先别删除旧文件，等我回复。'],
    ['任务还没完。发布。哦不，别发布，等通知。', '任务还没完。别发布，等通知。'],
    ['我想把周三，不对，是周五的会议取消。', '我想把周五的会议取消。'],
    ['我想改到周一。不对。改到周二，地点照旧。', '我想改到周二，地点照旧。'],
    ['我们下周三开会。不对，周五。地点不变。', '我们下周五开会。地点不变。'],
    ['我们周三开会。说错了，周五开会。', '我们周五开会。'],
    ['下周三，不对，安排在周五。', '安排在下周五。'],
    ['这个会定在周三，不是，周四。', '这个会定在周四。'],
    ['时间定在下午三点，哦不，四点。', '时间定在下午四点。'],
    ['把超时改成 15 秒，哦不，改成 50 秒。', '把超时改成 50 秒。'],
    ['保留旧版本，把标题改成红色，改口一下，改成蓝色。', '保留旧版本，把标题改成蓝色。'],
    ['先试一下，发到测试群，说错了，发到开发群，等我确认再发。', '先试一下，发到开发群，等我确认再发。'],
    ['用本地识别，不对，用云端识别，先显示原文。', '用云端识别，先显示原文。'],
    ['开会时间是下午三点，不对，下午四点，其他不变。', '开会时间是下午四点，其他不变。'],
  ]) {
    assert.equal(cleanTranscript(draft), draft)
    assert.equal(reviseDraft(draft, initialChoices(draftSuggestions(draft))), draft)
    assert.equal(reviseDraft(draft, draftSuggestions(draft)), expected, draft)
    assert.equal(reviseDraft(expected, draftSuggestions(expected)), expected)
  }
})

test('a later explicit reference can correct one earlier occurrence without dropping intervening sentences', () => {
  for (const [draft, expected] of [
    ['我们周三开会，下午三点。地点照旧。刚才说的周三不对，应该是周五。记得带材料。', '我们周五开会，下午三点。地点照旧。记得带材料。'],
    ['会议在周三。刚才说的周三不对。应该是周五。', '会议在周五。'],
    ['会议定在周三。地点不变。我刚才说错了，应该是周五。', '会议定在周五。地点不变。'],
    ['下午三点开会。地点照旧。刚才我说错了。是四点。记得带材料。', '下午四点开会。地点照旧。记得带材料。'],
    ['把超时改成15秒。其他都不要动。我刚刚说错了，应该是50秒。', '把超时改成50秒。其他都不要动。'],
    ['用千问识别。先保留原稿。前面说的千问改成云端。', '用云端识别。先保留原稿。'],
    ['把语音整理做成插件。保留预览。刚才说的插件改成独立模块。', '把语音整理做成独立模块。保留预览。'],
    ['先整理前端的日志。保留时间戳。把前面说的前端换成后端。', '先整理后端的日志。保留时间戳。'],
    ['开会时间是下午三点。刚才说的下午三点改成四点。', '开会时间是下午四点。'],
    ['先把背景设为红色。字体保持原样。刚才说的红色改成蓝色。', '先把背景设为红色。字体保持原样。刚才说的红色改成蓝色。'],
  ]) {
    const choices = draftSuggestions(draft)
    assert.equal(reviseDraft(draft, initialChoices(choices)), draft)
    assert.equal(reviseDraft(draft, choices), expected, draft)
  }
})

test('skip ambiguous references, changed conditions, incompatible units, reverse denials and overlapping chains', () => {
  for (const draft of [
    '周三做评审，周三还要开会。刚才说的周三改成周五。', '刚才说的周三改成周五。',
    '周三开会。刚才说的周三改成周四。刚才说的周四改成周五。',
    '先不要动周三的安排。我刚才说错了，应该是周五。', '我们周三做评审。周四再开会。我刚才说错了，应该是周五。',
    '我刚才说错了，应该是周五。', '先别提交。刚才说错了，应该是提交。', '刚才说的周三不对。应该是周五。',
    '把超时改成15秒。刚才说错了，应该是50分钟。', '这个标题用红色。刚才我说错了，应该是蓝色。',
    '先发给小林。刚才说的小林改成小张。', '请保留后端。刚才说的后端改成前端吧。',
    '把 timeout 写在这里。刚才说的 time 改成 wait。', '我不想用后端。刚才说的后端改成前端。',
    '把插件改个名。插件要保留。前面说的插件改成模块。', '先提交。前面说的提交改成推送。',
    '前面没有说日期。刚才说的周三不对，应该是周五。', '不是周三，是周五。',
    '先提交，不对，先别推送。', '先删除甲，不对，别删除乙。', '先别删除，不对，删除。',
    '周三，不对，周四，不对，周五。', '先提交，不对，别提交，不对，提交。',
    '下周三开会。刚才说的周三改成下周五。', '下午三点半出门。刚才说的三点改成上午四点。',
    '不改成红色，不对，改成蓝色。', '别发到测试群，说错了，发到开发群。', '要是周三不对，周五也可以。', '若周三不对，周五也不行。',
    '他觉得周三不对，周四排不开。', '如果会议改到周三，不对，周四也可以。', '周三不对周五也不对。',
    '超时 1.5 秒，不对，3 秒。', '我说的是 120 秒。前面说的 20 秒改成 30 秒。',
    '他认为周三，不对，周五也排不开。', '先拜访小林，先别提交，不对，先提交。',
    '超时 15 秒，不对，50 分钟。', '付款 15 元，不对，50 元。', '发给小林，说错了，发给小张。',
    '如果周三不对，就用周五。', '周三的结果不对，周五再算。', '不要改成红色，不对，改成蓝色。',
    '把周三，不对，周五的会议取消。运行 git status。', '“先提交，不对，先别提交”是个例子。',
  ]) {
    assert.equal(reviseDraft(draft, draftSuggestions(draft)), draft, draft)
    assert.equal(reviseDraft(draft, ['repair']), draft, draft)
  }
})

test('a disabled cleanup step only deselects the correction it made possible', () => {
  const possibleHomophone = '呃，请把绘画发到聊天里。'
  assert.equal(reviseDraft(possibleHomophone, initialChoices(draftSuggestions(possibleHomophone))), '请把绘画发到聊天里。')
  const draft = '周三，呃，不对，周四。先提交，不对，先别提交，等我确认。'
  const choices = draftSuggestions(draft)
  assert.deepEqual(initialChoices(choices), ['cleanup'])
  assert.equal(reviseDraft(draft, choices), '周四。先别提交，等我确认。')
  const unchecked = toggleSuggestion(draft, choices, 'cleanup', false)
  assert.equal(reviseDraft(draft, unchecked), '周三，呃，不对，周四。先别提交，等我确认。')
  assert.equal(reviseDraft(draft, toggleSuggestion(draft, unchecked, 'cleanup', true)), '周三，不对，周四。先别提交，等我确认。')
})

test('punctuation without evidence of a removed filler is a separate manual suggestion', () => {
  const draft = '但对于一些，用后面的话更正前面的话的情况，，我想把这个，插件拆开。，然后再看。'
  assert.equal(cleanTranscript(draft), draft)
  assert.deepEqual(draftSuggestions(draft), ['punctuation'])
  assert.deepEqual(initialChoices(draftSuggestions(draft)), [])
  assert.equal(reviseDraft(draft, ['punctuation']), '但对于一些用后面的话更正前面的话的情况，我想把这个插件拆开。然后再看。')
  assert.equal(reviseDraft('请帮我，呃，检查，，再看。', ['punctuation']), '请帮我，呃，检查，再看。')
  for (const text of ['不，要保留。', '周三、周五，下午三点。', '设置 1,200 毫秒，版本是 1.2.3。', '你确定吗？！', '等一下……别删！', '嗯，我同意。']) {
    assert.deepEqual(draftSuggestions(text), [])
    assert.equal(reviseDraft(text, ['punctuation']), text)
  }
})

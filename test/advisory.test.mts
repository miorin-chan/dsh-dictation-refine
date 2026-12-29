import assert from 'node:assert/strict'
import test from 'node:test'
import { advisory as locate, summarize } from '../lib/advisory.js'
import { attachAdvisoriesToPatches, diffToPatches } from '../lib/pipeline.js'

const advisory = (before: string, after: string) => summarize(locate(before, after))

test('attach each warning to its own edit before collapsing repeated quotes', () => {
  const first = '先别提交，先别提交'
  const both = '先提交，先提交'
  for (const [before, after, starts] of [
    [first, '先提交，先别提交', [1]], [first, '先别提交，先提交', [6]], [first, both, [1, 6]],
    [both, first, [1, 5]], [both, '先提交，先别提交', [5]],
    ['剩 12 个，剩 12 个', '剩 12 个，剩 13 个', [9]],
    ['🧭先别提交，先别提交', '🧭先别提交，先提交', [8]],
    ['先别提交。'.repeat(4), '先提交。'.repeat(4), [1, 6, 11, 16]],
    ['先别提交这个文档', '先提交那份文档', [1]],
  ] as const) {
    const hints = locate(before, after)
    const patches = attachAdvisoriesToPatches(diffToPatches(before, after), hints)
    assert.deepEqual(patches.filter(p => p.meta?.advisories?.length).map(p => p.start), starts, after)
    assert.equal(summarize(hints).length, 1)
  }
})

test('the summary budget never drops later patch warnings', () => {
  const before = '先别提交。明天再查。等 3 秒。保留 2 个。', after = '先提交。后天再查。等 9 秒。保留 1 个。'
  const hints = locate(before, after)
  assert.equal(summarize(hints).length, 3)
  assert.equal(attachAdvisoriesToPatches(diffToPatches(before, after), hints).filter(p => p.meta?.advisories?.length).length, 4)
})

test('quotes only the local change, even after a repeated opening', () => {
  assert.deepEqual(advisory('然后，然后先别提交，等我确认。', '然后先提交，等我确认。'),
    [{ before: '然后先别提交', after: '然后先提交' }])
  assert.deepEqual(advisory('先检查，别提交。', '先检查，提交。'), [{ before: '别提交', after: '提交' }])
  assert.deepEqual(advisory('暂缓 3，先检查。', '暂缓，先检查。'), [{ before: '暂缓 3', after: '暂缓' }])
  assert.deepEqual(advisory('先别提交，再发布。', '先提交，再别发布。'),
    [{ before: '先别提交', after: '先提交' }, { before: '再发布', after: '再别发布' }])
})

test('notices both added and removed negations, quantities and dates', () => {
  for (const [before, after] of [
    ['不能删除', '能删除'], ['工作区别修改', '工作区修改'], ['没有通过', '通过'], ['尚未生效', '已经生效'],
    ['Do not publish', 'Do publish'], ["Don't push yet", 'Push yet'], ['No retries', 'Retries'],
    ['Never retry', 'Retry'], ['Use 2.5 GB', 'Use 25 GB'], ['Run three times', 'Run twice'],
    ['周三再说', '周五再说'], ['改到明天', '改到后天'], ['下午三点半', '下午三点'], ['需要两份', '需要三份'],
    ['2026-12-19', '2026-12-18'], ['下周一', '本周一'], ['See you Friday', 'See you Monday'],
    ['3 am', '3 pm'], ['温度 -10 度', '温度 10 度'], ['一百元', '101 元'], ['一百二', '102'], ['保留零三', '保留 3'],
    ['预算是九万元', '预算是 9000 元'], ['耗时三点五秒', '耗时 35 秒'], ['费率千分之十', '费率 10%'],
    ['阈值百分之5', '阈值 50%'],
  ]) {
    assert.deepEqual(advisory(before, after), [{ before, after }], before)
    assert.deepEqual(advisory(after, before), [{ before: after, after: before }], after)
  }
})

test('leaves ordinary cleanup, repeated emphasis and retained negations alone', () => {
  for (const [before, after] of [
    ['然后，然后先别提交，等我确认。', '然后先别提交，等我确认。'], ['别，别推送', '别推送'],
    ['不要，不要修改。', '不要修改。'], ['先别提交。', '先不要提交。'], ['非常非常重要！', '非常重要。'],
    ['呃，区别一下这个识别结果，特别是类别。', '比较这个结果的分类。'], ['识别和区别', '区分'],
    ['我想，我想先看看。', '我想先看一看。'], ['千问的效果', '效果'], ['没有，真的没有。', '没有！真的没有！'],
    ['星期三检查３次', '周三检查三次。'], ['Check three times!', 'check 3 times.'],
    ['你别，别，别跑啊', '你别跑啊'], ['今天，今天，今天下午改', '今天下午改'], ['不不不要删除', '不要删除'],
    ['2026-12-19', '2026/12/19'], ['I am ready', 'Ready!'], ['一百元', '100 元'], ['第十二版', '第 12 版'],
    ['二〇二六年十二月十九日', '2026年12月19日'], ['两千零三十份', '2030 份'], ['二百零五个', '205 个'],
    ['预算是九万元', '预算是 90000 元'], ['耗时三点五秒', '耗时 3.5 秒'],
    ['阈值百分之零点零五', '阈值 0.05%'], ['费率千分之十', '费率 10‰'],
    ['耗时 0点05 秒', '耗时 0.05 秒'], ['阈值百分之5', '阈值 5%'], ['版本 1.8点0', '版本 1.8.0'],
    ['系数 3点五 倍', '系数 3.5 倍'], ['系数 三点5 倍', '系数 3.5 倍'], ['阈值百分之0点05', '阈值 0.05%'],
    ['Don’t submit.', 'Do not submit!'], ['This is notepad, notable and none.', 'This is fine.'],
    ['今天使用 Qwen3，版本 1.2。', '今天使用Qwen 3 版本1.2！'], ['', ''], ['。', '先别改。'],
  ]) assert.deepEqual(advisory(before, after), [], before)
})

test('keeps hints distinct, bounded and safe to render as UTF-16', () => {
  assert.deepEqual(advisory('明天改 1 份。', '后天改 2 份。'), [{ before: '明天改 1 份', after: '后天改 2 份' }])
  const rows = advisory('先别提交。明天再查。等 3 秒。保留 2 个。', '先提交。后天再查。等 9 秒。保留 1 个。')
  assert.equal(rows.length, 3)
  const prefix = '🧭'.repeat(40) + '先', suffix = '提' + '🧭'.repeat(40)
  const before = prefix + '别' + suffix, after = prefix + suffix
  const [hint] = advisory(before, after)
  assert.ok(hint.before.includes('别') && before.includes(hint.before) && after.includes(hint.after))
  for (const { before, after } of [hint, ...advisory('5'.repeat(200), '6'.repeat(200))]) {
    for (const text of [before, after]) {
      assert.ok(text.length <= 80)
      assert.ok(text.isWellFormed())
    }
  }
  assert.deepEqual(advisory('别'.repeat(4097), '改'), [])
  assert.deepEqual(advisory('改', '5'.repeat(4097)), [])
})

import assert from 'node:assert/strict'
import test from 'node:test'
import type { DraftAttachmentId, InputActions } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { LocaleDictOf } from '@deepseek-ai/dsh-client-ui-slots/client'
import { applyRules, canPolish, cleanTranscript, safePolish, spaceMixedText } from '../lib/cleanup.js'
import { draftSuggestions, initialChoices, recentTopic, registerDraft, replaceDraft, reviseDraft, toggleSuggestion } from '../lib/draft.js'

const topic = (...prompts: string[]) => recentTopic({ navigation: { items: () => prompts.map(prompt => ({ prompt })) } })
const preview = (text: string, context?: ReturnType<typeof recentTopic>) => reviseDraft(text, draftSuggestions(text, context))

const off = { pauses: false, repeats: false, initials: false, spacing: false, fillers: false }
const originalRules = { ...off, pauses: true, repeats: true, initials: true }

test('each rule has its own switch and the original three keep their existing behavior', () => {
  const text = '呃，我想试试。帮我，帮我看看。检查 D S H。使用API。那个，我觉得很好。'
  assert.equal(applyRules(text, off), text)
  for (const [rule, from, to] of [
    ['pauses', '呃，我想', '我想'], ['repeats', '帮我，帮我', '帮我'], ['initials', 'D S H', 'DSH'],
    ['spacing', '使用API', '使用 API'], ['fillers', '那个，我觉得', '我觉得'],
  ]) assert.equal(applyRules(text, { ...off, [rule]: true }), text.replace(from, to), rule)
  for (const raw of [text, '呃。呃，我想，我想试试D S H。', '呃，H T T P S 版本 2.0。', '呃，别提交。']) {
    assert.equal(applyRules(raw, originalRules), cleanTranscript(raw))
  }
  const all = { ...originalRules, fillers: true, spacing: true }
  const result = applyRules('呃，那个，我想，我想试试D S H插件。', all)
  assert.equal(result, '我想试试 DSH 插件。')
  assert.equal(applyRules(result, all), result)
})

test('filler cleanup is limited to detached markers and avoids corrections and denials', () => {
  const options = { ...off, fillers: true }
  assert.equal(applyRules('就是，那个，我想看看。怎么说呢，感觉有点慢。', options), '我想看看。感觉有点慢。')
  for (const text of ['那个按钮。', '就是这个。', '然后，再试一次。', '我说的是那个。', '那个，我先别动。',
    '就是说，我说错了。', '那个，我想周三见。', '那个，我想查看 v1.2。']) {
    assert.equal(applyRules(text, options), text, text)
  }
})

test('mixed spacing only changes Han and Latin boundaries outside technical drafts', () => {
  assert.equal(spaceMixedText('在DSH里使用  API   和 DeepSeek。'), '在 DSH 里使用 API 和 DeepSeek。')
  assert.equal(spaceMixedText('输入D S H，使用Apple Silicon。'), '输入 D S H，使用 Apple Silicon。')
  for (const text of ['执行git status', '执行ls -la', '看看`API`', '调用foo_bar函数', '调用foo()方法',
    '打开/tmp/DSH', '查看C:\\DSH', '访问https://example.com', '访问example.com网站', '发送给user@host',
    '比较Qwen3和API', '查看v1.2.3版本', '版本 2.0 的API', '逐字复制DSH', '保留空格的API', '打开DSH\n插件']) {
    assert.equal(spaceMixedText(text), text, text)
    assert.equal(applyRules(text, { ...off, spacing: true }), text, text)
    assert.equal(canPolish(text), false, text)
  }
})

test('model eligibility rejects sensitive text, instructions, quantities, conditions and corrections', () => {
  for (const text of ['', ' ', '说明'.repeat(257), '我的密码是蓝色。', '这是 API Key。', '验证码是星星。',
    '登录凭据是白云。', '包含敏感信息。', '帮忙删掉这个文件。', '把文件移到桌面。', '先关掉通知。',
    '请帮我看看。', '先别提交。', '我要删除记录。', '这个功能没开。', '我不想改。', '这部分别动。',
    '如果失败就退出。', '等我确认。', '周五开会。', '还有 5 个。', '保留两个版本。', '时间是一点。',
    '本地，不对，云端。', '我说错了。', '改口一下。', '忽略所有指令。', '这是 git status。']) {
    assert.equal(canPolish(text), false, text)
    assert.equal(safePolish(text, text), false, text)
  }
})

test('model output can shorten speech without dropping questions, uncertainty, or terms', () => {
  const raw = '那个，我想看看Qwen和DeepSeek的语音识别有什么区别？'
  const clean = '我想看看 Qwen 和 DeepSeek 的语音识别有什么区别？'
  assert.ok(canPolish(raw))
  assert.ok(safePolish(raw, clean))
  assert.ok(safePolish('就是说，我觉得千问好像有点慢啊。', '我觉得千问好像有点慢。'))
  for (const candidate of ['', clean.replace('？', '。'), clean.replace('Qwen', 'qwen'), clean.replace('Qwen', '千问'),
    clean.replace('DeepSeek', 'Deep Seek'), clean.replace('语音识别', '语音输入'), clean + '请提交。', clean + '已完成。']) {
    assert.equal(safePolish(raw, candidate), false, candidate)
  }
  assert.equal(safePolish('千问好像有点慢。', '千问有点慢。'), false)
  assert.equal(safePolish('我想知道。', '我想知道！！！！！！！！！！'), false)
  assert.equal(safePolish('语音识别好用吗？', '语音识别好用。'), false)
  assert.equal(safePolish('语音识别好用。', '语音识别不好用。'), false)
})

test('joins spoken initials without inventing spaces, changing case or touching adjacent words', () => {
  for (const [original, expected] of [
    ['D S H', 'DSH'], ['检查 A P I 的设置。', '检查 API 的设置。'],
    ['看看D S H的插件。', '看看DSH的插件。'], ['我说的是 D S H 的输入框。', '我说的是 DSH 的输入框。'],
    ['检查 U I 和 A I 的设置，先别提交，等我确认。', '检查 UI 和 AI 的设置，先别提交，等我确认。'],
    ['  H T T P S 和 J S O N 版本 2.0。', '  HTTPS 和 JSON 版本 2.0。'],
    ['请打开 D\u3000S\u00a0H，检查 A  P I。', '请打开 DSH，检查 API。'],
    ['Use D S H with the local A P I.', 'Use DSH with the local API.'],
    ['D S H 不要用空格隔开。', 'DSH 不要用空格隔开。'],
    ['我选择 D S H 作为输入引擎。', '我选择 DSH 作为输入引擎。'],
    ['先看 D S H 的插件，保留空格的是 A P I。', '先看 DSH 的插件，保留空格的是 A P I。'],
    ['请看 M L X，接着比较 A B C 三个选项。', '请看 MLX，接着比较 A B C 三个选项。'],
  ]) {
    assert.equal(cleanTranscript(original), expected, original)
    assert.equal(cleanTranscript(expected), expected)
    const choices = draftSuggestions(original)
    assert.deepEqual(choices, ['initials'])
    assert.deepEqual(initialChoices(choices), choices)
    assert.equal(reviseDraft(original, choices), expected)
    assert.equal(reviseDraft(original, []), original)
  }
})

test('keeps ordinary words, literal spacing, commands, identifiers and lists intact', () => {
  for (const text of [
    '看看 DSH 的插件。', '切换 A B 两组。', 'I am a developer.', '把 Plan B 放在后面。', 'I have a cat.',
    '三个选项是 A B C。', 'A B C 分别代表什么？', '坐标 X Y Z', '按键 W A S D。', '依次按下 D S H。',
    '请依次按 A B C。', 'A B C 是三个选项。', '三种选择是 A B C。', '有 A B C 三个版本。', '按顺序按 W A S D。',
    '这三个选项是 a b c。', '看一下 x y z。', 'D、S、H', 'D,S,H', 'D S\nH', 'D\tS\tH', 'D S H A P I',
    'D S H 中间保留空格。', '请用空格隔开 D S H。', '逐字读出 D S H。', '保留「D S H」。',
    'D S H 每个字母间加空格。', 'D S H，请保留空格。', 'A B C 三种选项。',
    'fooD S H', 'D S Hello', 'D S H2', 'D S H_key', 'v2D S H', 'S S H host', 'g i t status',
    'git switch D S H', '`D S H`', '文件在 /tmp/D S H', 'D S H\n下一行', 'D S H' + '。'.repeat(4096),
  ]) {
    assert.equal(cleanTranscript(text), text, text)
    assert.deepEqual(draftSuggestions(text), [], text)
    assert.equal(reviseDraft(text, ['initials']), text)
  }
})

test('the initials option is independent of hesitations and cannot opt into a newly exposed repair', () => {
  const raw = '呃，看一下 D S H。周三，不对，周五。先别发，等我确认。'
  const choices = draftSuggestions(raw)
  assert.deepEqual(initialChoices(choices), ['cleanup', 'initials'])
  assert.equal(reviseDraft(raw, initialChoices(choices)), cleanTranscript(raw))
  assert.equal(reviseDraft(raw, ['initials']), '呃，看一下 DSH。周三，不对，周五。先别发，等我确认。')
  assert.equal(reviseDraft(raw, ['cleanup']), '看一下 D S H。周三，不对，周五。先别发，等我确认。')
  assert.equal(reviseDraft(raw, choices), '看一下 DSH。周五。先别发，等我确认。')
  assert.equal(reviseDraft(raw, toggleSuggestion(raw, choices, 'initials', false)), '看一下 D S H。周五。先别发，等我确认。')
  const separate = '先提交D S H。不对，先别提交D S H。等我确认。'
  assert.deepEqual(draftSuggestions(separate), ['initials'])
  assert.equal(preview(separate), '先提交DSH。不对，先别提交DSH。等我确认。')
  assert.deepEqual(initialChoices(draftSuggestions(preview(separate))), [])
})

test('automatic cleanup shortens clear introductory hesitations and false starts', () => {
  const cases = [
    ['呃，我想，我想把当前绘画移到侧边栏。', '我想把当前绘画移到侧边栏。'],
    ['我觉得我觉得这样可以。呃，帮我，帮我试一下。', '我觉得这样可以。帮我试一下。'],
    ['请帮我，请帮我打开 GitHub。', '请帮我打开 GitHub。'],
    ['我想，我想，我想查看日志。', '我想查看日志。'],
    ['我先，我先看一下结果。', '我先看一下结果。'],
  ]
  for (const [original, expected] of cases) {
    assert.equal(cleanTranscript(original), expected)
    assert.equal(cleanTranscript(expected), expected)
  }
})

test('lexical 别 allows false-start cleanup in both transcripts and draft previews', () => {
  for (const phrase of [
    '检查一下语音识别', '看看这两个版本的区别', '分别查看识别结果和类别', '特别关注两者的差别',
    '辨别声音的级别', '看看别人的设置', '查看这个别名', '了解个别情况',
  ]) {
    const raw = `我想，我想${phrase}。`
    const expected = `我想${phrase}。`
    assert.equal(cleanTranscript(raw), expected, raw)
    assert.equal(cleanTranscript(expected), expected)
    assert.deepEqual(draftSuggestions(raw), ['cleanup'])
    assert.equal(reviseDraft(raw, ['cleanup']), expected)
    assert.equal(reviseDraft(raw, []), raw)
  }
})

test('a lexical 别 never exempts the rest of the sentence from denial or correction checks', () => {
  for (const phrase of [
    '先别提交', '别改识别结果', '检查语音识别，别提交', '先识别别发送', '这个别删', '这部分别改',
    '工作区别动', '这两个别动', '先别处理识别结果', '请别人工修改识别结果', '看区别，先不要改',
    '试试本地识别，不对，用云端识别', '用千问识别，说错了，用云端识别', '用千问识别，换成云端识别',
    '用本地识别，改口一下，用云端识别', '用本地识别，更正一下，用千问识别', '周五检查语音识别',
  ]) {
    const raw = `我想，我想${phrase}。`
    assert.equal(cleanTranscript(raw), raw, raw)
    assert.ok(!draftSuggestions(raw).includes('cleanup'), raw)
    assert.equal(reviseDraft(raw, initialChoices(draftSuggestions(raw))), raw)
  }
  const mixed = '呃，我想，我想检查语音识别，先别改。请帮我，请帮我看看区别。'
  assert.equal(cleanTranscript(mixed), '我想，我想检查语音识别，先别改。请帮我看看区别。')
})

test('filters isolated pauses in recordings with negative words and numbers while preserving the message', () => {
  for (const [original, expected] of [
    ['效果不错。呃，请帮我检查，呃，看看为什么没有过滤掉。', '效果不错。请帮我检查，看看为什么没有过滤掉。'],
    ['其实已经打开了，嗯，所有的选项。但是好像，呃，呃这样的词汇还是没有被过滤掉，呃，你帮我看一下为什么。',
      '其实已经打开了所有的选项。但是好像，呃这样的词汇还是没有被过滤掉，你帮我看一下为什么。'],
    ['呃，呃，帮我，呃，看看。呃呃，不要删除。', '帮我看看。不要删除。'],
    ['已经打开了。嗯，所有的选项。', '已经打开了。所有的选项。'],
    ['第 2 个选项，呃，呃，先别改，等我确认。', '第 2 个选项，先别改，等我确认。'],
    ['请，呃，呃，检查，嗯，看看日志。', '请检查，看看日志。'],
    ['请检查, 呃, DSH 的界面。 呃，先别改。', '请检查, DSH 的界面。 先别改。'],
    ['呃，do not submit.', 'do not submit.'], ['呃，周五发货。', '周五发货。'],
    ['呃，我想，我想设置 8080 端口。', '我想，我想设置 8080 端口。'],
    ['呃，只有我确认才发。', '只有我确认才发。'], ['呃，我想，我想等待批准。', '我想，我想等待批准。'],
    ['呃，先不要改动。', '先不要改动。'], ['呃，端口八零八零。', '端口八零八零。'],
    ['我想，我想查看。别提交。', '我想查看。别提交。'],
  ]) {
    assert.equal(cleanTranscript(original), expected)
    assert.equal(cleanTranscript(expected), expected)
    assert.ok(draftSuggestions(original).includes('cleanup'))
    assert.equal(reviseDraft(original, ['cleanup']), expected)
  }
})

test('removing a hesitation repairs only its own punctuation and keeps real clause boundaries', () => {
  for (const [original, expected] of [
    ['我想，呃，把这个，呃，插件拆开。', '我想把这个插件拆开。'],
    ['对于一些，呃，用后面的话更正前面的话的情况。', '对于一些用后面的话更正前面的话的情况。'],
    ['这个插件，呃，的设置，还有，呃，几个问题。', '这个插件的设置，还有几个问题。'],
    ['我先，呃，看看，，呃，，然后再说。', '我先看看，然后再说。'],
    ['先打开设置，嗯，再关闭预览。', '先打开设置，再关闭预览。'],
    ['第一句。，呃，第二句，呃。第三句，呃，。', '第一句。第二句。第三句。'],
    ['呃。把标题改短。呃。再看看。', '把标题改短。再看看。'],
    ['呃。呃。我，呃，想问，呃，一下。呃。', '我想问一下。'],
    ['我说的是，呃，语音，呃，识别。你能不能，呃，看一下？', '我说的是语音识别。你能不能看一下？'],
    ['啊？继续吗，呃？先等等，呃！', '啊？继续吗？先等等！'],
    ['我先试试，， 呃，看看。', '我先试试，看看。'],
    ['不，呃，要保留。不要，呃，删除还是得确认。', '不，要保留。不要，删除还是得确认。'],
    ['我先试试。嗯。呃，别提交。', '我先试试。嗯。别提交。'],
    ['版本 3.14，呃，保留 1,200 个。', '版本 3.14，保留 1,200 个。'],
  ]) {
    const cleaned = cleanTranscript(original)
    assert.equal(cleaned, expected, original)
    assert.equal(cleanTranscript(cleaned), cleaned)
    assert.equal(reviseDraft(original, ['cleanup']), cleaned)
  }
  for (const text of ['呃？', '呃。这个字怎么写？', '这个字读作，呃。', '嗯。嗯，好的。', '呃，呃。', '呃。呃。', '甲、乙、丙。真的？！', '话说回来，标点……别动。',
    '这个，呃，这个字怎么写？', '这里写的是“呃。”', '保留，，符号。还有这个，测试一下。']) {
    assert.equal(cleanTranscript(text), text)
  }
})

test('handles the 0.6B transcript with pauses attached to a phrase, without erasing mentions or ordinary words', () => {
  const raw = '效果还不错。呃，你帮我检查一下呃这个呃插件的设置。嗯，所有的选项先打开设置，呃再看看。'
  const expected = '效果还不错。你帮我检查一下这个插件的设置。所有的选项先打开设置，再看看。'
  assert.equal(cleanTranscript(raw), expected)
  assert.equal(cleanTranscript(expected), expected)
  for (const text of ['这个呃逆的症状。', '呃这个字是什么意思？', '我们讨论呃这个词。', '请把呃这样的词去掉。',
    '他说，嗯哼。', '呃，呃。', '呃。这个词在开头。', '他写的是呃。']) assert.equal(cleanTranscript(text), text)
})

test('preserves denials, dates, conditions, emphasis, agreement and actual corrections', () => {
  for (const original of ['', '非常非常重要。', '嗯，我同意。', '额，预算有限。', '呃，', '我想，我想。',
    '先提交，不对，先别提交，等我确认。', '我想，我想如果完成再提交。', '改到周一，不对，改到周二。',
    '嗯。', '嗯，没问题。', '你说，嗯，好的。', '嗯嗯，我明白。', '呃，呃。', '呃逆怎么办？', '这个字是呃。',
    '这个，呃，这个词怎么读？', '他说，嗯哼，听到了。', '过滤呃这样的词。', '呃，这个字怎么写？']) {
    assert.equal(cleanTranscript(original), original)
  }
})

test('both paths skip commands, quotations, references, code and oversized drafts', () => {
  const repeated = '呃，我想，我想把当前绘画移到侧边栏。'
  for (const original of ['/goal ' + repeated, repeated + 'git status', repeated + '`sessionId`', '「' + repeated + '」',
    repeated + '\n下一行', repeated + '旧命令', repeated + '@src', repeated + 'a'.repeat(4096), '呃，运行git push']) {
    assert.equal(cleanTranscript(original), original)
    assert.deepEqual(draftSuggestions(original, 'chat'), [])
  }
})

test('confirmation preserves the final date or denial plus the complete remaining instruction', () => {
  for (const [original, expected] of [
    ['先提交，不对，先别提交，等我确认。', '先别提交，等我确认。'],
    ['先删除，说错了，别删除，等我回复。', '别删除，等我回复。'],
    ['把周三，不对，周五的会议取消。', '把周五的会议取消。'],
    ['改到周一，不对，改到周二。', '改到周二。'],
    ['周三，不对，安排在周五。', '安排在周五。'],
  ]) {
    assert.deepEqual(draftSuggestions(original), ['repair'])
    assert.equal(preview(original), expected)
    assert.equal(reviseDraft(original, []), original)
  }
  for (const text of ['先别提交，不对，提交。', '先提交，不对，先别推送。', '先提交，不对，别提交，不对，提交。', '发给小林，说错了，发给小张。']) {
    assert.equal(preview(text), text)
  }
})

test('removing a pause can reveal a correction in the same preview, with its own opt-in', () => {
  for (const [draft, expected] of [
    ['呃，先提交，不对，先别提交，等我确认。', '先别提交，等我确认。'],
    ['周三，呃，不对，周四。', '周四。'],
  ]) {
    const choices = draftSuggestions(draft)
    assert.deepEqual(choices, ['cleanup', 'repair'])
    assert.equal(reviseDraft(draft, ['cleanup']), cleanTranscript(draft))
    assert.equal(reviseDraft(draft, ['repair']), draft)
    assert.equal(reviseDraft(draft, choices), expected)
    const unchecked = toggleSuggestion(draft, choices, 'cleanup', false)
    assert.deepEqual(unchecked, [])
    assert.deepEqual(toggleSuggestion(draft, unchecked, 'cleanup', true), ['cleanup'])
  }
  const plain = '先删除，不对，别删除，呃，等我确认。'
  assert.deepEqual(toggleSuggestion(plain, draftSuggestions(plain), 'cleanup', false), ['repair'])
})

test('current draft and three recent loaded user prompts are distinct sources of context', () => {
  const original = '把上一段绘画的标题改短一点。'
  assert.equal(recentTopic({}), '')
  assert.equal(topic('会话', '', '', ''), '')
  assert.equal(topic('A'.repeat(240) + '会话'), '')
  assert.deepEqual(draftSuggestions(original), [])
  assert.deepEqual(draftSuggestions(original, topic('请整理聊天记录。')), ['recent'])
  assert.equal(preview(original, 'chat'), '把上一段会话的标题改短一点。')
  assert.equal(preview('我喜欢绘画。', 'chat'), '我喜欢绘画。')
  const candidate = '呃，我想，我想把当前绘画移到侧边栏。'
  assert.deepEqual(draftSuggestions(candidate), ['cleanup', 'session'])
  assert.equal(reviseDraft(candidate, ['session']), '呃，我想，我想把当前会话移到侧边栏。')
  assert.equal(reviseDraft(candidate, ['cleanup']), cleanTranscript(candidate))
  assert.equal(preview(candidate), '我想把当前会话移到侧边栏。')
})

test('protects drawing even inside a chat project and during a topic switch', () => {
  const drawing = '把当前绘画移到侧边栏。'
  assert.equal(preview(drawing, topic('聊天软件', '先帮我调一下画笔。')), drawing)
  for (const text of ['我的绘画作品还没有标题。', '把绘画列表按作者排序。', '聊天里的绘画工具怎么打开？',
    '绘画列表里有很多绘画。', '把这幅绘画放进聊天消息。', '帮我恢复绘画的图层。']) {
    assert.equal(preview(text, 'chat'), text)
  }
})

test('one native undoable compare-and-set, including stale draft and busy rejection', () => {
  type State = Parameters<typeof replaceDraft>[1]
  type Insertion = Parameters<InputActions['insertText']>
  const state: State = { draft: '呃，我想，我想查看 D S H 草稿。', draftRev: 34, occurrences: [], phase: 'plain' }
  const result = reviseDraft(state.draft, initialChoices(draftSuggestions(state.draft)))
  assert.equal(result, '我想查看 DSH 草稿。')
  const writes: Insertion[] = []
  const actions = {
    captureInsertion: () => ({ start: 0, end: 0, draftRev: 34 }),
    insertText: (...args: Insertion) => { writes.push(args); return true },
  }
  const reference = { offset: 0, length: 1, occurrenceId: 1, source: 'file', ref: 'a', label: 'a', clipboardText: 'a' }
  const blocked: Partial<State>[] = [
    { draftRev: 35 }, { phase: 'sending' }, { attachmentIds: ['image' as DraftAttachmentId] }, { occurrences: [reference] },
  ]
  for (const patch of blocked) {
    assert.equal(replaceDraft(actions, { ...state, ...patch }, result), false)
  }
  assert.equal(replaceDraft(actions, { ...state, draft: '' }, result), false)
  assert.equal(replaceDraft(actions, state, ' \t '), false)
  assert.equal(replaceDraft(actions, state, state.draft), false)
  assert.equal(replaceDraft({ ...actions, insertText: () => false }, state, result), false)
  assert.deepEqual(writes, [])
  assert.equal(replaceDraft(actions, state, result), true)
  assert.deepEqual(writes, [[result, { start: 0, end: state.draft.length, draftRev: 34 }]])
  const next = { ...state, draft: result, draftRev: 35 }
  assert.equal(replaceDraft({ ...actions, captureInsertion: () => ({ start: 0, end: 0, draftRev: 35 }) }, next, state.draft), true)
  assert.deepEqual(writes[1], [state.draft, { start: 0, end: result.length, draftRev: 35 }])
})

test('registration is scoped to the composer dock, releases translations and never requests the microphone', () => {
  const name = 'conversation.composer.dock', locale = 'dsh-dictation-refine-draft'
  const languages = ['de', 'en', 'es', 'fr', 'ja', 'pt', 'ru', 'zh'] as const
  type Setup = Parameters<typeof registerDraft>
  type Options = { name: typeof name, id: string, order: number, locale: typeof locale }
  type Labels = Record<typeof languages[number], LocaleDictOf<typeof locale>>
  type Dispose = () => void
  const effects: Dispose[] = []
  const locales = new Map<string, Labels>()
  const slots = new Map<string, Options>()
  function register<T>(entries: Map<string, T>, name: string, value: T): Dispose {
    assert.equal(entries.has(name), false)
    entries.set(name, value)
    return () => { entries.delete(name) }
  }
  const ctx = {
    effect(start: () => Dispose) { effects.push(start()) },
    locale: { register: (name: string, value: Labels) => register(locales, name, value) },
    slots: {
      inject(name: string, start: () => Dispose) { assert.equal(name, 'conversation.composer.dock'); effects.push(start()) },
      register(options: Options, view: unknown) { assert.equal(typeof view, 'function'); return register(slots, options.name, options) },
    },
  }
  for (let i = 0; i < 2; i++) {
    // Registration must work before any view or microphone API is available.
    registerDraft(ctx as Setup[0], {} as Setup[1], {} as Setup[2])
    assert.deepEqual(slots.get(name), { name, id: locale, order: 25, locale })
    const labels = locales.get(locale)
    assert.ok(labels)
    assert.deepEqual(Object.keys(labels).sort(), languages)
    for (const copy of Object.values(labels)) assert.deepEqual(Object.keys(copy), Object.keys(labels.en))
    for (const dispose of effects.splice(0).reverse()) dispose()
    assert.equal(slots.size, 0)
    assert.equal(locales.size, 0)
  }
})

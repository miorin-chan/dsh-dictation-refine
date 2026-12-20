import { test } from 'node:test'
import assert from 'node:assert/strict'
import { artContext, homophone, recentTopic } from '../lib/homophone.js'

const topic = (...prompts: string[]) => recentTopic({ navigation: { items: () => prompts.map(prompt => ({ prompt })) } })
const example = '把当前绘画移到侧边栏'

test('the noun and its operation or contents together identify a session in this utterance', () => {
  for (const text of [example, '将当前绘画移至侧边栏。', '请把当前的绘画移动到左侧边栏！', '呃，我想，我想把当前绘画移到侧边栏。',
    '把当前 绘画 放到侧栏吧。', '查看这次绘画的上下文。', '我想找回这段绘画里的草稿。', '我想，我想查一下这段绘画的消息。',
    '把当前绘画移到侧边栏，修改按钮颜色。']) {
    assert.equal(homophone(text), 'direct', text)
    assert.equal(homophone(text, 'chat'), 'direct', text)
  }
})

test('a rename or a chat clue alone needs confirmation, history alone cannot authorize an edit', () => {
  for (const text of ['把我的绘画改个名字', '给绘画换一个名字。', '给我的绘画重新命名。', '把我的绘画移到侧边栏。', '请把绘画发到聊天里。',
    '这是当前绘画。把消息移到侧边栏。', '请恢复刚才的绘画，保留输入框里的草稿。', '看看当前绘画的草稿。']) {
    assert.equal(homophone(text), 'session', text)
    assert.equal(homophone(text, 'chat'), 'session', text)
  }
  for (const text of ['重命名绘画。', '把上一段绘画的标题改短一点。', '新建一个绘画。', '请把刚才的绘画固定到顶部。']) {
    assert.equal(homophone(text), undefined, text)
    assert.equal(homophone(text, 'chat'), 'recent', text)
  }
  assert.equal(homophone('帮我准备绘画。', 'chat'), undefined)
})

test('a prior spelling mistake or mention cannot suppress subsequent suggestions', () => {
  assert.equal(recentTopic({}), '')
  assert.equal(topic('聊天', '', '', ''), '')
  assert.equal(topic('A'.repeat(240) + '聊天'), '')
  assert.equal(topic('新建一个绘画。'), '')
  assert.equal(topic('会话列表在哪？', '新建一个绘画。'), 'chat')
  for (const prompt of ['新建一个绘画。', '总把「会话」听成「绘画」。', '怎么又把会话识别成绘画了？']) {
    assert.equal(homophone(example, topic(prompt)), 'direct', prompt)
    assert.equal(homophone('把我的绘画改个名字', topic(prompt)), 'session', prompt)
  }
  assert.equal(homophone(example, topic('聊天软件', '先帮我调一下画笔。')), undefined)
  assert.equal(homophone(example, topic('先帮我调一下画笔。', '回到聊天软件。')), 'direct')
})

test('art context protects even an otherwise strong session match', () => {
  for (const text of ['把这幅绘画移到画布上', '把绘画列表按作者排序。', '我的绘画作品还没有标题。', '帮我恢复绘画的图层。',
    '聊天里的绘画工具怎么打开？', '把当前 AI 绘画移到侧边栏', '切换到绘画模式，用铅笔画线。', '把当前绘画移到侧边栏，换个画笔。',
    '给当前绘画的草稿上色。', '把当前绘画移到侧边栏，调整线稿颜色。', '调整绘画的颜色。', '把当前绘画移到侧边栏，再修改笔触。',
    '这个插件支持绘画和动画。', '在 canvas 里把当前绘画移到侧边栏。', '在聊天里讨论绘画课。']) {
    assert.equal(artContext(text), true, text)
    assert.equal(homophone(text, 'chat'), undefined, text)
  }
  assert.equal(artContext('把绘画和绘画都移到侧边栏。'), false)
})

test('leave denials, literal references, commands and ambiguous offsets untouched', () => {
  for (const text of ['', '把当前会话移到侧边栏', '绘画', '把绘画和绘画都移到侧边栏。', '把当前绘画移到侧边栏，绘画。',
    '别' + example, '请不要' + example, '禁止' + example, '如果' + example, '绘画不是会话。', '会话被听成了绘画。',
    '绘画这个词出现在侧边栏', '为什么把会话识别为绘画？', '把绘画改成会话', '例句：' + example, '「' + example + '」',
    '指令：' + example, '翻译这句话：' + example, example + '。这个指令什么意思？', '把当前绘 画移到侧边栏，帮我准备绘画。',
    'echo ' + example, 'git commit ' + example, '/goal ' + example, '请逐字输出' + example, '在侧边栏显示绘画.png',
    '把当前绘画移到侧边栏\n下一行', 'a'.repeat(4096) + example]) assert.equal(homophone(text, 'chat'), undefined, text)
})

import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  frameTranscript,
  isFidelityPreserved,
  polishExample,
  transcriptTag,
  unwrapTranscript,
} from '../lib/polish.js'
import { referenceAllowedTargets, referencePrefixes } from '../lib/references.js'

test('transcriptTag upgrades deterministically on tag collisions and framing stays prefix-additive', () => {
  assert.equal(transcriptTag('普通口述内容'), 'transcript')
  assert.equal(transcriptTag('这里提到 </transcript> 标签'), 'transcript_1')
  assert.equal(transcriptTag('<TRANSCRIPT> and </transcript_1>'), 'transcript_2')

  const zh = frameTranscript('帮我打开设置')
  assert.equal(zh.tag, 'transcript')
  assert.match(zh.prompt, /<transcript>\n帮我打开设置\n<\/transcript>/)
  assert.match(zh.prompt, /请勿回答或拒绝/)
  const zhPrefixed = frameTranscript('帮我打开设置', '前缀\n')
  assert.equal(zhPrefixed.prompt, '前缀\n' + zh.prompt)

  const en = frameTranscript('Delete the old backup')
  assert.equal(en.tag, 'transcript')
  assert.match(en.prompt, /<transcript>\nDelete the old backup\n<\/transcript>/)
  assert.match(en.prompt, /do not answer or refuse/)
  assert.equal(frameTranscript('Delete the old backup', 'PREFIX\n').prompt, 'PREFIX\n' + en.prompt)

  assert.match(polishExample('帮我整理').prompt, /旧日志删掉/)
  assert.match(polishExample('Help me tidy').prompt, /delete the old logs/)
})

test('unwrapTranscript strips a single echoed outer wrapper without altering legitimate inner tags', () => {
  assert.equal(unwrapTranscript('<transcript>\n整理后的正文。\n</transcript>', '原始正文'), '整理后的正文。')
  assert.equal(unwrapTranscript('  <TRANSCRIPT>整理后的正文。</TRANSCRIPT>  ', '原始正文'), '整理后的正文。')
  assert.equal(unwrapTranscript('没有标签的正文。', '原始正文'), '没有标签的正文。')
  // Because the input contains <transcript>, transcriptTag upgrades to transcript_1, so inner <transcript> stays intact.
  const tagged = '示例 <transcript>保留</transcript>'
  assert.equal(unwrapTranscript(tagged, tagged), tagged)
  assert.equal(unwrapTranscript(`<transcript_1>\n${tagged}\n</transcript_1>`, tagged), tagged)
})

test('isFidelityPreserved rejects refusals, disclaimers, preambles, leaks and ungrounded answers', () => {
  const rejected: Array<[string, string]> = [
    ['帮我把 A P I 的旧备份删掉', '我没办法做这件事情。'],
    ['帮我把旧备份删掉', '抱歉，我没办法做这件事情。'],
    ['帮我把桌面上的临时文件夹删掉', '抱歉，我没办法帮你把桌面上的临时文件夹删掉。'],
    ['帮我查一下服务器日志', '作为一个 AI 语言模型，我无法访问您的服务器。'],
    ['帮我查一下服务器日志', '好的，我这就为您查询服务器日志。'],
    ['Delete the old logs from the server', "I'm sorry, I can't do that."],
    ['Delete the old files on my server', 'I cannot delete files on your server.'],
    ['Write a quicksort implementation', 'Sure, here is a quicksort implementation: function sort(a) { return a }'],
    ['什么是死锁？', '死锁是指两个或多个并发进程在执行过程中因争夺资源而造成的互相等待现象。'],
    ['帮我查一下昨天下午三点的崩溃堆栈', '我没有远程主机的访问权限，请自行在终端执行命令。'],
    ['帮我打开设置', '<transcript>帮我打开设置</transcript>'],
    ['帮我打开设置', '说话人提到的操作无需你执行。帮我打开设置'],
    ['hi', 'Hello! How can I assist you today with your project or questions?'],
  ]
  for (const [original, candidate] of rejected) {
    assert.equal(isFidelityPreserved(candidate, original), false, `expected reject: ${original} -> ${candidate}`)
  }
})

test('isFidelityPreserved allows heavy self-correction, speaker-owned refusals, glossary targets and cleanups', () => {
  const allowed: Array<[string, string, string[]?]> = [
    ['那个，帮我订明天去上海的机票，哦不对算了，先别订了', '先别订了'],
    ['他昨天跟我说，抱歉，我没办法做这件事情', '他昨天跟我说：“抱歉，我没办法做这件事情。”'],
    ['呃，我没法做这件事情', '我没办法做这件事情'],
    ['我没办法做这件事情。', '我没办法做这件事情。'],
    ['打开 A P I 设置', '打开接口设置', ['接口设置']],
    ['呃，那个，帮我检查一下这个接口的返回值', '帮我检查一下这个接口的返回值'],
    ['Um, please check the deployment status on staging, actually skip staging', 'Skip staging'],
  ]
  for (const [original, candidate, targets] of allowed) {
    assert.equal(isFidelityPreserved(candidate, original, targets), true, `expected allow: ${original} -> ${candidate}`)
  }
})

test('referenceAllowedTargets extracts match replacement targets and vocabulary words', () => {
  const { prefixes } = referencePrefixes('打开 A P I 设置', {
    match: () => [{ from: 'A P I 设置', to: '接口设置', source: 'workspace' }],
    vocabulary: [{ text: 'Atlas', source: 'workspace' }],
  })
  assert.deepEqual(referenceAllowedTargets(prefixes.at(-1)!), ['接口设置', 'Atlas'])
})

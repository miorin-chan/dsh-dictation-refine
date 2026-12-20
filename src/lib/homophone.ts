import type { TurnNavigationItem } from '@deepseek-ai/dsh-client-ui-chat/client'
import { canReviewTranscript } from './cleanup.js'

export type Topic = 'art' | 'chat' | ''

const artTerms = /幅|画布|画笔|绘图|绘制|美术|作者|作品|构图|图层|画家|画作|插画|水彩|素描|临摹|涂鸦|艺术|画板|画廊|画画|图库|油画|铅笔|颜料|摄影|动画|\b(?:drawing|painting|canvas)\b/iu
const drawing = /(?:\bAI|学习?|练习|喜欢)\s*绘画|绘画\s*(?:课|工具|软件|风格|板|技|教程|创作|功能|模式|素材|展|比赛|插件|模型|文件)/iu
const technique = /上色|涂色|填色|线稿|草图|调色|笔触|笔刷|色彩|色块|画风|绘画的?(?:颜色|背景|尺寸|分辨率|轮廓|细节|阴影)/u
const chatTerms = /聊天|对话|会话|侧边?栏|消息|输入框|上下文|历史记录|草稿|\bsessions?(?:id)?\b/iu

export function artContext(text: string): boolean {
  return artTerms.test(text) || drawing.test(text) || technique.test(text)
}

/** Only inspect the last three loaded prompt previews. A bare 绘画 could itself be an earlier mishearing. */
export function recentTopic(chat: { navigation?: { items(): readonly Pick<TurnNavigationItem, 'prompt'>[] } }): Topic {
  const items = chat.navigation?.items().slice(-3) ?? []
  for (const item of items.reverse()) {
    const prompt = item.prompt.slice(0, 240)
    if (artContext(prompt)) return 'art'
    if (chatTerms.test(prompt)) return 'chat'
  }
  return ''
}

// Preserve the spelling in quoted examples, explicit corrections and instructions about the word itself.
const literal = /字面|原词|这个词|这两个字|这句话|一词|同音|发音|读音|误听|听成|听错|误识|误写|(?:识别|转写|写|读)(?:为|成|错)|示例|例句|原文|原话|说的是|指令|翻译|照读|复述/u
const spelling = /(?:改成|改为|换成|保留)绘画|绘画(?:改成|改为|换成|替换为)会话/u
const command = /\b(?:echo|printf|sed|grep|powershell)\b|[\w.-]绘画|绘画(?:[\w-]|\.\w)/iu
const denied = /[不没勿禁未]|(?<!识)别|如果|假如|除非|\b(?:no|not|never|unless)\b/iu

// Require both sides of the same noun. A sidebar elsewhere in the prompt doesn't identify the object.
const move = /(?:当前|这段|这次)的?绘画(?:移动?|挪|放|固定)(?:到|至|在)[左右]?侧边?栏(?:中|里|上|顶部)?(?:吧|吗)?(?=[，,。.!！?？；;、]|$)/u
const contents = /(?:当前|这段|这次|本次|上一段|上次|刚才)的?绘画(?:(?:的|[里中]的?)(?:上下文|聊天记录|消息|输入框)|[里中]的?草稿)/u
const rename = /绘画(?:改|换)(?:个|一个|一下)?名|绘画重新命名|(?:重命名|重新命名)我的绘画/u
const activity = /标题|列表|置顶|归档|重命名|恢复|关闭|删除|新建|上一段|上一次|上次|固定到顶部/u

/** Only the direct result allows an automatic edit. Both other results require an explicit choice. */
export function homophone(text: string, topic: Topic = ''): 'direct' | 'session' | 'recent' | undefined {
  if (topic === 'art' || !canReviewTranscript(text) || !text.includes('绘画')) return
  if (artContext(text) || command.test(text) || denied.test(text)) return
  const compact = text.replace(/\s+/gu, '')
  // Normalizing spaces must not move the evidence from a separated 绘 画 onto a different match.
  if (compact.indexOf('绘画') !== compact.lastIndexOf('绘画') || literal.test(compact) || spelling.test(compact)) return
  if (move.test(compact) || contents.test(compact)) return 'direct'
  if (chatTerms.test(text) || rename.test(compact)) return 'session'
  if (topic === 'chat' && activity.test(compact)) return 'recent'
}

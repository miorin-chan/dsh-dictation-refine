// Shared by the Host and the optional draft review. No recording, model or session state.
const protectedDraft = /[\r\n\uFFFC`“”‘’「」『』《》"'<>@#$\\/{}\[\]|=&]|\b(?:git|npm|pnpm|sudo|rm|curl|python3?|bash|node|ssh|sh|zsh|chmod|docker|kubectl)\b|--\w|命令|代码|逐字|原样|照抄|引用|口令|变量名|拼写/iu

export function canReviewTranscript(text: unknown): boolean {
  return typeof text === 'string' && text.length > 0 && text.length <= 4096 && !protectedDraft.test(text)
}

// A date or a denial makes collapsing repeated words risky. It does not make a
// separate hesitation in that sentence (or another sentence) part of the command.
const preserveOpening = /[不没勿未无禁否等若才除只需须]|如果|确认|说错|改口|更正|改成|改到|改为|换成|应该是|(?:周|星期)[一二三四五六日天]|[零〇一二三四五六七八九十]{2}|\p{N}|\b(?:no|not|never|unless|until|if|wait)\b/iu

// Mask known words only for this check. Leave ambiguous boundaries like
// 工作区 + 别, 这部分 + 别 and 别 + 处理 intact, and check every remaining 别.
const lexicalBie = /识别|辨别|鉴别|判别|甄别|特别|类别|级别|差别|性别|告别|离别|(?<!工作|分|社)区别|(?<!部)分别|(?<![这那哪每几两一二三四五六七八九十])个别|别人(?!工|为)|别名(?!义)|别的/gu

function hasProhibition(text: string): boolean {
  return text.includes('别') && text.replace(lexicalBie, '').includes('别')
}

const pause = /(^|[，,、\t ]+)((?:呃+|嗯)(?:[，,、\t ]+(?:呃+|嗯))*)(?:[，,、\t ]+(?=[\p{Script=Han}A-Za-z0-9])|[，,、\t ]*$)/gu
const mention = /^(?:这个字|这个词|这两个字|这样的词|这种词|怎么写|怎么读|是什么意思|是(?:个|一种)?语气词)/u
const reply = /^(?:好的?|对的?|是的?|没错|没问题|可以|行|我同意|同意|明白了?|知道了|收到)(?:[，,、 ]|$)/u

function insidePhrase(before: string, after: string): boolean {
  if (!/^\p{Script=Han}/u.test(after)) return false
  if (/(?:不|不要|不是|不想|不行|别|不对|没必要)$/u.test(before)) return false
  if (/^(?:然后|但是|不过|所以|如果|不对|说错了|等我|先别|再说|也就是说)/u.test(after)) return false
  return /(?:[把将给和的要想请]|(?<!现)在|帮我|我们|我先|还有|对于|关于|[这那哪每]个|[这那一有]些|一种|一段|一个|能不能|可不可以|说的是)$/u.test(before)
    || /^(?:的\p{Script=Han}|一下|改成|拆成|做成|变成|换成)/u.test(after)
    || /[我你他她]$/u.test(before) && /^(?:想|打算|准备|希望|现在|确实|觉得|需要|可以)/u.test(after)
    || before.endsWith('语音') && /^(?:输入|转写|识别)/u.test(after)
    || before.endsWith('了') && /^(所有|全部|这些|那些)/u.test(after)
}

function removePause(match: string, separator: string, sounds: string, offset: number, sentence: string): string {
  const before = sentence.slice(0, offset)
  const after = sentence.slice(offset + match.length)
  // The sentence terminator is outside this match. Drop a dangling comma with
  // a trailing hesitation, but never empty the only utterance or a reply.
  if (!after) return before.trim() && sounds.includes('呃') && !/(?:读作|写作|是|念作)$/u.test(before) ? '' : match
  // Don't turn a standalone response into silence or erase the word being discussed.
  if (/^[呃嗯，,、\t ]+$/u.test(after) || mention.test(after)) return match
  if (sounds.includes('嗯') && reply.test(after)) return match
  if (!before) return separator.match(/^[\t ]*/u)?.[0] ?? ''
  if (insidePhrase(before, after)) return ''
  // Only normalize the boundary we just edited, including mixed-language spacing.
  const comma = separator.match(/[，,、]/u)?.[0]
  return comma ? comma + (comma === ',' && /\s/u.test(separator) ? ' ' : '') : ' '
}

// A recognizer may omit one or both commas (检查一下呃这个呃插件). Require a
// familiar phrase on at least one side. Never treat an attached 嗯 as a pause.
function removeAttached(match: string, comma: string, offset: number, sentence: string): string {
  const before = sentence.slice(0, offset)
  const after = sentence.slice(offset + match.length)
  if (mention.test(after) || after.startsWith('逆') || /(?:写作|读作|念作|这个字是)$/u.test(before)) return match
  if (insidePhrase(before, after)) return ''
  if (/^(?:再看看|再试|然后|你帮我|我想|请帮我)/u.test(after) && (comma || !before)) return comma
  if (/(?:一下|看看|试试)$/u.test(before) && /^(?:这个|那个|这些|那些)/u.test(after)) return ''
  return match
}

export type RuleOptions = {
  pauses: boolean
  repeats: boolean
  initials: boolean
  spacing: boolean
  fillers: boolean
}

// Only remove detached discourse markers before a fresh opening. Keep noun
// phrases (那个按钮), emphasis (就是这个) and sequencing (然后再试) intact.
const filler = /^(\s*)(?:(?:那个|就是|就是说|怎么说呢)[，,、 ]+)+(?=我|其实|这次|现在|好像|感觉|请帮我|帮我)/u
const repeatedOpening = /^(\s*)(我想|我先|我觉得|我打算|帮我|请帮我|我们先|我希望)(?:[，,、 ]*\2)+(?=[\p{Script=Han}A-Za-z])/u

function cleanSpeech(text: string, { pauses, repeats, fillers }: Pick<RuleOptions, 'pauses' | 'repeats' | 'fillers'>): string {
  // Some recognizers put the pause in a sentence of its own.
  const spoken = pauses && /[^呃嗯，,、\s。！？!?；;]/u.test(text)
    ? text.replace(/(^|[。！？!?；;])(?:[ \t]*呃+。)+/gu, (match, boundary: string, offset: number) =>
      mention.test(text.slice(offset + match.length).trimStart()) ? match : boundary) : text
  return spoken.replace(/[^。！？!?；;]+/gu, sentence => {
    const body = pauses && /[呃嗯]/u.test(sentence) ? sentence.replace(pause, removePause)
      .replace(/([，,、]?)呃+(?!呃)(?=\p{Script=Han})/gu, removeAttached) : sentence
    if (preserveOpening.test(body) || hasProhibition(body)) return body
    const opening = fillers ? body.replace(filler, '$1') : body
    return repeats ? opening.replace(repeatedOpening, '$1$2') : opening
  })
}

export function cleanHesitations(text: string): string {
  return canReviewTranscript(text) ? cleanSpeech(text, { pauses: true, repeats: true, fillers: false }) : text
}

// Match a whole run, then check its length. Never take a prefix of a longer
// spelling or consume whitespace around the abbreviation (including tabs).
const initials = /(?<![\p{Script=Latin}\p{N}_-])[A-Z](?:\p{Zs}+[A-Z](?![\p{Script=Latin}\p{N}_-]))+/gu
const commonPair = /^(?:AI|UI|UX|ID|IP|PC|OS|JS|TS|VR|AR|DB|PR)$/u
const listBefore = /(?:(?:选项|[个种]选择|坐标|按键|快捷键|变量|字母表)(?:是|有|为|分别是)?|(?:分别|依次|逐个|逐一|按顺序)(?:按下?|输入)?)[：:]?$/u
const listAfter = /^(?:分别|依次|逐个|逐一|是?[这那]?[两二三四五几\d][个种](?:选项|字母|按键|变量|坐标|版本|方案))/u
const explicitSpacing = /(?<!不|别|不要)(?:保留空格|用空格|加空格|分开写)|(?<!用)空格(?:隔开|分开|分隔)|不要连写|别连写/u
const clauseBreak = /[，,。！？；;]/u

export function joinInitials(text: string): string {
  if (!canReviewTranscript(text)) return text
  return text.replace(initials, (run, start: number) => {
    const joined = run.replace(/\p{Zs}/gu, '')
    if (joined.length > 5 || (joined.length === 2 && !commonPair.test(joined)) || protectedDraft.test(joined)) return run
    const left = text.slice(Math.max(0, start - 20), start).trimEnd()
    const right = text.slice(start + run.length, start + run.length + 20).trimStart()
    if (listBefore.test(left) || listAfter.test(right)) return run
    // A request about another phrase should not protect this one as well.
    if (explicitSpacing.test(left.split(clauseBreak).at(-1) ?? '') || explicitSpacing.test(right.split(clauseBreak, 1)[0])) return run
    if (/^[，,]\s*(?:请)?(?:保留空格|分开写|不要连写|别连写)/u.test(right)) return run
    return joined
  })
}

export function cleanTranscript(text: string): string {
  return joinInitials(cleanHesitations(text))
}

// Extra rules skip whole technical drafts. Keep the original three rules'
// handling of initials, e.g. “H T T P S 版本 2.0”, for existing preferences.
const technical = /[_+*%~^()\t]|[a-z0-9][.:-][a-z0-9]|[a-z]\d|\d[a-z]|\b(?:ls|cd|mv|cp|pip|yarn|npx|wget|brew|make|go test|cargo|powershell)\b|保留空格|不要加空格|别加空格/iu
const hanLatin = /(?<=\p{Script=Han}) *(?=[A-Za-z])|(?<=[A-Za-z]) *(?=\p{Script=Han})/gu

export function spaceMixedText(text: string): string {
  return canReviewTranscript(text) && !technical.test(text) ? text.replace(hanLatin, ' ') : text
}

export function applyRules(text: string, options: RuleOptions): string {
  if (!canReviewTranscript(text)) return text
  const spoken = cleanSpeech(text, { ...options, fillers: options.fillers && !technical.test(text) })
  const joined = options.initials ? joinInitials(spoken) : spoken
  return options.spacing ? spaceMixedText(joined) : joined
}

const sensitive = /密码|密钥|验证码|身份证|手机号|银行卡|账号|凭证|凭据|令牌|私钥|隐私|机密|敏感|保密|password|token|secret|api\s*key/iu
const instruction = /请|帮我|帮忙|务必|必须|需要|要是|假如|执行|运行|打开|关闭|关掉|删除|删掉|修改|提交|推送|发布|发送|安装|卸载|重启|上传|下载|转账|付款|忽略|指令|提示词|(?:^|[，,。！？!?])\s*(?:先|把|将|给我|你来)|\b(?:please|ignore|execute|delete|submit|send|run)\b/iu
const quantities = /[零〇两二三四五六七八九十百万亿]|千(?!问)|一(?!下|些|直|起|样|般)|今天|明天|昨天|后天|下周|上周|本周|下月|上午|下午|今晚/u

export function canPolish(text: string): boolean {
  return canReviewTranscript(text) && text.length <= 512 && /\p{Script=Han}/u.test(text)
    && !technical.test(text) && !sensitive.test(text) && !instruction.test(text) && !quantities.test(text)
    && !preserveOpening.test(text) && !hasProhibition(text)
}

// Accept only surface edits. Keep the order of content words, uncertainty,
// question boundaries and case-sensitive terms, including Chinese names.
function polishContent(text: string): string {
  return cleanSpeech(text, { pauses: true, repeats: true, fillers: true })
    .replace(/[啊呀啦](?=[，,。！？!?]|$)/gu, '')
    .replace(/？/gu, '?').replace(/[，,、。！!；;\s]/gu, '')
}

export function safePolish(original: string, candidate: string): boolean {
  if (!canPolish(original) || !canPolish(candidate)) return false
  if (candidate.replace(/\s/gu, '').length > original.replace(/\s/gu, '').length + 1) return false
  const terms = (text: string) => text.match(/[A-Za-z]+/gu)?.join(' ')
  return terms(original) === terms(candidate) && polishContent(original) === polishContent(candidate)
}

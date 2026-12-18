// Review-only edits. Offsets refer to a single immutable draft, never to a
// previous chat message or a guess about which recording produced the text.
import { canReviewTranscript } from './cleanup.js'

export interface TranscriptEdit {
  start: number
  end: number
  text: string
}

interface Change {
  from: string
  to: string
  edits: TranscriptEdit[]
}

export interface Correction extends Change {
  id: 'repair' | `repair:${number}` | `repair:reference:${number}`
}

const boundary = /[，,、。；;！？!?]/u
const cue = /(?:[哦噢啊][，,、 ]*不(?:对)?|不对|(?:我)?说错了|更正一下|改口一下|(?<=[，,。])不是(?=[，,。]))(?:[，,、。 ]*(?:应该是|我说的是|我的意思是|其实是|是))?/gu
const guarded = /[不没勿禁否若]|(?<!识)别|如果|假如|除非|要是|认为|觉得/u
const partialNumber = /[.\d零〇一二两三四五六七八九十百千万]$/u
const qualifier = /^(?:[上下这本](?=周|星期)|上午|下午|早上|晚上|中午)/u
const number = '[零〇一二两三四五六七八九十百千万0-9]{1,7}'
const engine = '(?:千问|本地|云端|DeepSeek|Qwen)'
const verb = '(改到|改成|定在|安排在|换成|用)?'
// Require the same kind of value on both sides. In particular, a changed
// unit, recipient name, amount or arbitrary number is not a safe substitution.
const timePatterns = [
  '(?:上|下|这|本)?(?:周|星期)[一二三四五六日天]',
  `(?:上午|下午|早上|晚上|中午)?${number}点(?:半|${number}分)?`,
  ...['毫秒', '秒', '分钟', '小时'].map(unit => `${number} ?${unit}`),
]
const values = [
  ...timePatterns,
  '[红蓝绿紫灰黄橙黑白粉]色',
  ...['识别', '转写', ''].map(suffix => engine + suffix),
].map(pattern => ({
  whole: new RegExp(`^${pattern}$`, 'u'),
  occurrences: timePatterns.includes(pattern) ? new RegExp(pattern, 'gu') : undefined,
  left: new RegExp(`${verb} ?(${pattern})$`, 'u'),
  right: new RegExp(`^${verb} ?(${pattern})`, 'u'),
}))

function change(start: number, end: number, from: string, to: string, verbPrefix = ''): Change | undefined {
  // An abbreviated correction (下午三点 → 四点) retains the original time frame.
  const prefix = from.match(qualifier)?.[0]
  if (prefix && !qualifier.test(to)) to = prefix + to
  if (from === to) return
  to = verbPrefix + to
  return { from, to, edits: [{ start, end, text: to }] }
}

function adjacent(before: string, after: string, rightStart: number): Change | undefined {
  const left = before.match(/[^，,、。；;！？!?]+$/u)?.[0].trim() ?? ''
  const right = after.split(boundary, 1)[0].trim()
  if (!left || !right || guarded.test(left)) return
  // A repeat of the exact verb and object can retract a positive instruction.
  // Never infer permission from a retracted denial, or consume a later condition.
  const action = left.match(/^(?:先)?((?:提交|删除|发送|发布|推送|执行)[\p{Script=Han}A-Za-z]{0,12})$/u)
  const retracted = right.match(/^(?:先)?(?:别|不要)(.+)$/u)
  if (action && retracted && action[1] === retracted[1]) {
    const start = before.length - left.length
    if (/(?:呃+|嗯)[，,、 ]+$/u.test(before.slice(0, start))) return
    return change(start, rightStart + right.length, left, right)
  }

  const group = left.match(/发到([\p{Script=Han}]{1,6}群)$/u)?.[1]
  const target = right.match(/^发到([\p{Script=Han}]{1,6}群)$/u)?.[1]
  if (group && target) return change(before.length - group.length, rightStart + right.length, group, target)

  const activity = left.match(/(?:开会|出发|见面|上线|发版)$/u)?.[0] ?? ''
  const subject = left.slice(0, left.length - activity.length)
  for (const kind of values) {
    const old = kind.left.exec(subject)
    const next = kind.right.exec(right)
    if (!old || !next) continue
    const [, originalVerb, from] = old
    const [, repeated, to] = next
    if (originalVerb && repeated && originalVerb !== repeated) return
    if (!originalVerb && repeated && old.index !== 0) return
    if (partialNumber.test(subject.slice(0, old.index))) return
    const tail = right.slice(next[0].length)
    if (tail && (activity ? tail !== activity : !/^(?:的|开会|出发|见面|上线|发版|识别|转写)/u.test(tail))) return
    const fix = change(before.length - activity.length - from.length, rightStart + next[0].length,
      from, to, originalVerb ? '' : repeated)
    if (fix && activity && !tail) fix.edits[0].text += activity
    return fix
  }
}

// A separate, explicit amendment may refer back over unrelated sentences.
// Require a complete amendment and a unique literal earlier occurrence.
const amendment = /(?<=^|[。！？!?；;]) *(?:我|把)?(?:刚才|刚刚|前面|上面|之前)(?:我)?(?:说错了[，,。 ]*(?:应该是|是)|(?:说|提到)(?:的是|的)?([\p{Script=Han}A-Za-z0-9]{1,12}?)[，, ]*(?:不对[，,。 ]*)?(?:改成|换成|改为|应该是|更正为))([\p{Script=Han}A-Za-z0-9]{1,12})(?:。|$)/gu

function amendmentNotes(text: string) {
  return Array.from(text.matchAll(amendment), match => {
    const [sentence, named, to] = match
    const start = match.index
    let from: string | undefined = named
    if (!from) {
      // With no named original, only consider one unambiguous time of the same kind.
      const pattern = values.find(kind => kind.whole.test(to))?.occurrences
      const earlier = pattern && text.slice(0, start).match(pattern)
      if (earlier?.length === 1) from = earlier[0]
    }
    return { start, end: start + sentence.length, from, to }
  })
}

// A unique, explicitly named term may be corrected without trying to infer
// which words sound alike. Keep partial words, quantities and recipients out.
function canAmend(prefix: string, start: number, from: string, to: string): boolean {
  const lead = prefix.slice(0, start).split(boundary).at(-1) ?? ''
  const tail = prefix.slice(start + from.length)
  if (guarded.test(lead) || partialNumber.test(lead) || /(?:[上下本这]|上午|下午|早上|晚上|中午)$/u.test(lead)) return false
  if (/^(?:半|\d|[零一二三四五六七八九十]+分)/u.test(tail)) return false
  const known = values.find(kind => kind.whole.test(from))
  if (known) return known.whole.test(to)
  if (values.some(kind => kind.whole.test(to))) return false
  if ((/[A-Za-z]$/u.test(lead) && /^[A-Za-z]/u.test(from)) || (/[A-Za-z]$/u.test(from) && /^[A-Za-z]/u.test(tail))) return false
  if (/发给|转给|发到|收件|金额|付款|转账|删除|执行|密码/u.test(lead)) return false
  return [from, to].every(term => /^[\p{Script=Han}A-Za-z]{2,12}$/u.test(term)
    && !guarded.test(term) && !/[零〇一二两三四五六七八九十百千万]|[吧了呢啊吗]$|提交|删除|发送|发布|执行|推送/u.test(term))
}

export function corrections(text: string): Correction[] {
  if (!canReviewTranscript(text)) return []
  const found: Correction[] = []
  const notes = amendmentNotes(text)
  const inNote = (offset: number) => notes.some(note => offset >= note.start && offset < note.end)
  // A second note about the first replacement is a chain, even if its only
  // earlier occurrence is inside that first note. Don't apply half of it.
  for (const [index, note] of notes.entries()) {
    const { from, to } = note
    if (!from || notes.some(other => other !== note && (other.from === from || other.from === to || other.to === from))) continue
    const prefix = text.slice(0, note.start)
    const start = prefix.indexOf(from)
    if (start < 0 || inNote(start) || start !== prefix.lastIndexOf(from) || !canAmend(prefix, start, from, to)) continue
    const fix = change(start, start + from.length, from, to)
    if (!fix) continue
    fix.edits.push({ start: note.start, end: note.end, text: '' })
    found.push({ id: `repair:reference:${index}`, ...fix })
  }
  const markers = [...text.matchAll(cue)]
  for (const [index, marker] of markers.entries()) {
    const start = marker.index, end = start + marker[0].length
    if (inNote(start)) continue
    const before = text.slice(0, start).replace(/[，,、。\s]+$/u, '')
    const after = text.slice(end).replace(/^[，,、。\s]+/u, '')
    if (marker[0] === '不对' && before.length === start) continue
    // Skip a chain like A → B → C rather than offer a partial retraction.
    const previous = markers[index - 1], next = markers[index + 1]
    if (previous && !boundary.test(before.slice(previous.index + previous[0].length).replace(/^[，,、。 \t]+/u, ''))) continue
    if (next && !boundary.test(text.slice(text.length - after.length, next.index).replace(/[，,、。 \t]+$/u, ''))) continue
    const fix = adjacent(before, after, text.length - after.length)
    if (!fix) continue
    found.push({ id: index === 0 ? 'repair' : `repair:${index}`, ...fix })
  }
  const overlaps = (a: Change, b: Change) => a.edits.some(x => b.edits.some(y => x.start < y.end && y.start < x.end))
  return found.filter(fix => !found.some(other => other !== fix && overlaps(fix, other)))
    .sort((a, b) => a.edits[0].start - b.edits[0].start)
}

export function applyCorrections(text: string, choices: readonly string[], onEdit?: (edit: TranscriptEdit) => void): string {
  const edits = corrections(text).filter(item => choices.includes(item.id)).flatMap(item => item.edits)
  for (const edit of edits.sort((a, b) => b.start - a.start)) {
    onEdit?.(edit)
    text = text.slice(0, edit.start) + edit.text + text.slice(edit.end)
  }
  return text
}

// Manual only: the recognizer may already have removed a hesitation. Without
// the original sound, even a comma inside a phrase might be intentional.
export function tidyPunctuation(text: string): string {
  if (!canReviewTranscript(text)) return text
  return text.replace(/，{2,}/gu, '，').replace(/，(?=[。！？；])|(?<=[。！？；])，/gu, '')
    .replace(/(对于一些|关于这个|[把将][这那一]个|[这那]种|一个新的|我想把|请帮我|语音(?=，(?:识别|输入|转写)))，(?!呃|嗯|不对|说错了)(?=\p{Script=Han})/gu, '$1')
}

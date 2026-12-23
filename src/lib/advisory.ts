// These are hints for the writer, never a verdict on the edited text. Keep
// offsets into the two originals so each hint can quote the actual wording.
interface Token {
  index: number
  key: string
  start: number
  end: number
  watch: boolean
}

const words = new RegExp([
  /识别|辨别|鉴别|判别|甄别|特别|类别|级别|差别|性别|告别|离别|(?<!工作|分|社)区别|(?<!部)分别|个别|别人|别的|别名/,
  /未来|无论|不过|不管|千问|禁止|没有/,
  /(?<date>(?:上上?|下下?|本|这)?个?(?:周|星期|礼拜)[一二三四五六日天末]|今天|昨天|明天|前天|后天|今晚|明晚|上午|下午|中午|晚上|(?<=点)半)/,
  /(?<number>[零〇一二两三四五六七八九十百千万亿]+|(?:(?<![0-9０-９])[-−])?[0-9０-９]+(?:[.．:：][0-9０-９]+)*[%％]?)/,
  /[a-z]+(?:['’][a-z]+)?|\p{L}/u,
].map(pattern => pattern.source).join('|'), 'giu')
const negative = /^(?:别|不|没|没有|未|无|勿|禁止|no|not|never|without|cannot|[a-z]+n['’]t)$/u
const date = /^(?:today|tomorrow|yesterday|tonight|monday|tuesday|wednesday|thursday|friday|saturday|sunday|january|february|march|april|june|july|august|september|october|november|december)$/u
const digit = '零一二三四五六七八九'
// Normalize only unambiguous readings. Leave colloquial forms such as 一百二 for review.
function numberKey(key: string): string {
  const value = key.replaceAll('〇', '零').replaceAll('两', '二')
  if (/^[零一二三四五六七八九]+$/u.test(value)) return [...value].map(ch => digit.indexOf(ch)).join('')
  const normalized = value.replace(/^十/u, '一十').replace(/[零一二三四五六七八九]/gu, ch => String(digit.indexOf(ch)))
  const match = /^(?:([1-9])千)?(?:0?([1-9])百)?(?:0?([1-9])十)?(0?[1-9])?$/u.exec(normalized)
  if (!match || !/[千百十]/u.test(normalized)) return key
  const [, thousands, hundreds, tens, ones] = match
  if (ones?.length === 1 && !tens || thousands && !hundreds && tens && !normalized.includes('千0')) return key
  return String(Number(thousands ?? 0) * 1000 + Number(hundreds ?? 0) * 100 + Number(tens ?? 0) * 10 + Number(ones ?? 0))
}
const english = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten',
  'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen', 'twenty']

function tokenize(text: string): Token[] {
  return Array.from(text.matchAll(words), (match, index) => {
    const start = match.index, end = start + match[0].length
    let key = match[0].normalize('NFKC').toLowerCase()
    // A lone 一 is common in 看一看, 一下, 一些 and 一直. Only treat it as
    // a quantity with a classifier or on its own.
    const count = key !== '一' || !text[end] || /[个项台次份条天周月年号点分秒元张件套本版种]/u.test(text[end])
    const negated = negative.test(key), value = english.indexOf(key)
    const time = /^(?:am|pm)$/u.test(key) && /\d\s*$/u.test(text.slice(Math.max(0, start - 4), start))
    const watch = negated || !!match.groups?.date || date.test(key) || time || value >= 0 || !!match.groups?.number && count
    if (negated) key = '−'
    else if (match.groups?.date) key = key.replace(/个?(?:周|星期|礼拜)/u, '周').replace('周天', '周日')
    else if (count && match.groups?.number && !/^[\d−-]/u.test(key)) key = numberKey(key)
    else if (value >= 0) key = String(value)
    return { index, start, end, key, watch }
  })
}

// Re-align at the nearest matching word. Bound the search even when the
// model rewrites an entire passage. Punctuation never enters the alignment.
function align(a: Token[], i: number, b: Token[], j: number): [number, number] {
  const limit = 24
  for (let gap = 1; gap <= limit; gap++) {
    for (let x = 0; x <= gap && i + x < a.length; x++) {
      if (a[i + x].key === b[j + gap - x]?.key) return [i + x, j + gap - x]
    }
  }
  return [Math.min(a.length, i + limit), Math.min(b.length, j + limit)]
}

function changed(tokens: Token[], start: number, end: number): Token[] {
  const span = tokens.slice(start, end)
  const watched = span.filter(t => t.watch)
  if (!watched.length) return []
  // Allow one or more copies of the same opening, e.g. “不要，不要，不要”.
  for (let length = 1; length <= start && length <= span.length; length++) {
    if (span.length % length === 0 && span.every((t, n) => t.key === tokens[start - length + n].key)) return []
  }
  return watched
}

const boundary = /[，,。！？!?；;\r\n]|\.(?!\d)/u

// For a deleted or added value at a clause end, quote the preceding verb
// on the side with no value, not the start of an unrelated next clause.
function atEnd(text: string, tokens: Token[], index: number): boolean {
  return index > 0 && !boundary.test(text.slice(tokens[index - 1].end, tokens[index].start))
    && (!tokens[index + 1] || boundary.test(text.slice(tokens[index].end, tokens[index + 1].start)))
}

function excerpt(text: string, tokens: Token[], index: number): string {
  const token = tokens[Math.max(0, index)] ?? tokens.at(-1)
  if (!token) return ''
  const left = text.slice(Math.max(0, token.start - 24), token.start).split(boundary).at(-1)!
  const right = text.slice(token.end, token.end + 32).split(boundary, 1)[0]
  const quote = text.slice(token.start - left.length, Math.min(token.end + right.length, token.start - left.length + 80))
  return quote.replace(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/gu, '').trim()
}

type Quote = { before: string; after: string }
export type Advisory = Quote & { removed: Token[]; added: Token[] }

export function advisory(before: string, after: string): Advisory[] {
  if (!before || !after || before === after || before.length > 4096 || after.length > 4096) return []
  const a = tokenize(before), b = tokenize(after)
  const hints: Advisory[] = []
  let i = 0, j = 0
  while (i < a.length || j < b.length) {
    if (a[i]?.key === b[j]?.key) { i++; j++; continue }
    const [nextI, nextJ] = align(a, i, b, j)
    const removed = changed(a, i, nextI), added = changed(b, j, nextJ)
    if (removed.length || added.length) {
      const from = excerpt(before, a, removed[0]?.index ?? (atEnd(after, b, added[0].index) ? i - 1 : i))
      const to = excerpt(after, b, added[0]?.index ?? (atEnd(before, a, removed[0].index) ? j - 1 : j))
      if (from && to && from !== to) hints.push({ before: from, after: to, removed, added })
    }
    i = nextI
    j = nextJ
  }
  return hints
}

export function summarize(hints: readonly Quote[]): Quote[] {
  const items: Quote[] = []
  for (const { before, after } of hints) {
    if (!items.some(item => item.before === before && item.after === after)) items.push({ before, after })
    if (items.length === 3) break
  }
  return items
}

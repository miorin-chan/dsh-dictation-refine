import { diffToPatches } from '@miorin/text-morphisms/core'
import { validExampleText } from '@miorin/text-morphisms/glossary'

type Range = [number, number]
export type Candidate = {
  text: string
  source: 'raw' | 'polished'
  edits: Range[]
  restored: Range[]
}

// All coordinates are UTF-16. Only start/end refer to the surrounding draft.
type Passage = {
  start: number
  end: number
  source: Candidate['source']
  original: string
  delivered: string // before any review switches
  reviewed: string // after switches, before manual edits
}
type Draft = { text: string; passages: Passage[] }

function boundary(text: string, index: number) {
  return !/[\uDC00-\uDFFF]/.test(text.charAt(index))
}

// The longest matching prefix and suffix may overlap. In that case a single
// splice could have happened anywhere between `first` and `start`.
function change(before: string, after: string) {
  const length = Math.min(before.length, after.length)
  let start = 0, tail = 0
  while (start < length && before[start] === after[start]) start++
  if (!boundary(before, start) || !boundary(after, start)) start--
  while (tail < length && before.at(-1 - tail) === after.at(-1 - tail)) tail++
  if (!boundary(before, before.length - tail) || !boundary(after, after.length - tail)) tail--
  const first = Math.min(start, length - tail)
  const end = before.length - Math.min(tail, length - start)
  return { first, start, end, to: after.slice(start, end + after.length - before.length) }
}

function manualEdit(draft: Draft, text: string): Passage[] {
  if (!draft.passages.length || !text) return []
  const { first, start, end, to } = change(draft.text, text)
  const delta = text.length - draft.text.length
  if (delta > 0 && (start !== end || first !== start)) {
    // The editor may batch additions at both ends. Require the entire old
    // draft to survive exactly once, including any surrounding typed text.
    const offset = text.indexOf(draft.text)
    if (offset >= 0 && offset === text.lastIndexOf(draft.text)) {
      return draft.passages.map(p => ({ ...p, start: p.start + offset, end: p.end + offset }))
    }
  }
  return draft.passages.flatMap(p => {
    // Typing next to a recording stays outside it. An undo can be recognized
    // even at either edge if it recovers an exact earlier version.
    if (first === start && p.start <= start && end <= p.end) {
      const next = text.slice(p.start, p.end + delta)
      if (next === p.reviewed || next === p.delivered) return [{ ...p, end: p.end + delta }]
    }
    if (end <= p.start) return [{ ...p, start: p.start + delta, end: p.end + delta }]
    if (first >= p.end) return [p]
    if (first < p.start || end > p.end || (first !== start && (first === p.start || end === p.end))) return []
    // No paste event is available here. Keep short in-place corrections only,
    // with an unchanged anchor in the recording and no new lines.
    if (end - start > 16 || to.length > 16 || [...to].length > 8 || /[\r\n\u2028\u2029]/u.test(to)) return []
    const remaining = draft.text.slice(p.start, start) + draft.text.slice(end, p.end)
    if (!/[\p{L}\p{N}]/u.test(remaining) && !(p.source === 'polished' && to === p.original)) return []
    return [{ ...p, end: p.end + delta }]
  })
}

// Narrow word-level patches so only characters actually changed are marked.
function differences(before: string, after: string) {
  let delta = 0
  return diffToPatches(before, after).map(patch => {
    const part = change(before.slice(patch.start, patch.end), patch.to ?? '')
    const start = patch.start + part.start, end = patch.start + part.end
    const output = start + delta
    delta += part.to.length - (end - start)
    return { start, end, to: part.to, output }
  })
}

function marks(p: Passage, text: string) {
  if (text === p.delivered) return { edits: [], restored: [] }
  const manual = differences(p.reviewed, text)
  const edits: Range[] = manual.map(({ output, to }) => [output, output + to.length])
  const restored: Range[] = []
  if (p.delivered !== p.reviewed) {
    // A switch can also redo an edit, or stop at an intermediate pipeline
    // step. Only mark changes that actually reached the original wording.
    const unresolved = differences(p.reviewed, p.original)
    for (const patch of differences(p.delivered, p.reviewed)) {
      const a = patch.output, b = a + patch.to.length
      if (unresolved.some(o => o.start === a || o.start < b && o.end > a)) continue
      let delta = 0, kept = true
      for (const { start, end, to } of manual) {
        if (start === a && a === b) kept = false
        else if (end <= a) delta += to.length - (end - start)
        else if (start < b) kept = false
      }
      if (kept) restored.push([a + delta, b + delta])
    }
  }
  return { edits, restored }
}

// A switch after a manual edit changes the review baseline without erasing
// the author's words. Move every switched machine block back onto the old
// baseline; give up if a switch touches or borders a manual edit.
function rebaseReviewed(owner: Passage, current: string, next: string) {
  const manual = differences(owner.reviewed, current)
  const switches = differences(current, next)
  if (!switches.length) return owner.reviewed
  const kept = manual.map(patch => ({ start: patch.output, end: patch.output + patch.to.length }))
  if (switches.some(patch => kept.some(range => patch.start <= range.end && patch.end >= range.start))) return
  function map(position: number) {
    let mapped = position
    for (const patch of manual) {
      const outputEnd = patch.output + patch.to.length
      if (position >= outputEnd) mapped = position + patch.end - outputEnd
      else if (position <= patch.output) break
      else return
    }
    return mapped
  }
  let reviewed = '', cursor = 0
  for (const patch of switches) {
    const start = map(patch.start), end = map(patch.end)
    if (start === undefined || end === undefined || start < cursor || end - start !== patch.end - patch.start) return
    if (owner.reviewed.slice(start, end) !== current.slice(patch.start, patch.end)) return
    reviewed += owner.reviewed.slice(cursor, start) + patch.to
    cursor = end
  }
  return reviewed + owner.reviewed.slice(cursor)
}

function clip(ranges: Range[], from: number, to: number, last: boolean): Range[] {
  return ranges.filter(([a, b]) => a === b ? a >= from && (a < to || last && a === to) : a < to && b > from)
    .map(([a, b]) => [Math.max(a, from) - from, Math.min(b, to) - from])
}

// Even small changes can accumulate into an entirely typed sentence.
function retainsDictation(text: string, edits: Range[]) {
  let cursor = 0, untouched = ''
  for (const [start, end] of edits) {
    untouched += text.slice(cursor, start)
    cursor = end
  }
  untouched += text.slice(cursor)
  return /[\p{L}\p{N}]/u.test(untouched) && text.length - untouched.length <= Math.max(8, text.length / 2)
}

function unsafe(body: string) {
  const text = body.normalize('NFKC').replace(/\p{Cf}/gu, '')
  return /密[码碼钥鑰]|口令|私[钥鑰]|令牌|验证码|助记词|凭证|password|passwd|passphrase|secret|token|bearer|authorization|cookie|(?:api|private|access)[ _-]?key|\b(?:otp|pwd|pin)\b/iu.test(text)
    || /(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-|AKIA|AIza)[\w-]{6,}|[\w+/=-]{24,}/iu.test(text)
    || /@|:\/\/|www\.|(?:^|\s)[~/]|[a-z]:\\|(?:\d[ .()-]*){7}|\b[\w-]+\.(?:com|org|net|dev|cn|io)\b/iu.test(text)
    || /[\uFFFC`{}<>]|(?:^|\s)(?:\$ |#!|(?:const|let|var|import|function)\s)|=>|\w+\s*=|\w+\([^)]*\)/u.test(text)
}

function collect({ passages, text }: Draft) {
  const result: Candidate[] = []
  if (text.trimStart().startsWith('/') || text.includes('```')) return result
  for (const p of passages) {
    const body = text.slice(p.start, p.end)
    if (unsafe(body)) continue
    const { edits, restored } = marks(p, body)
    const length = body.trimEnd().length
    let cursor = 0
    for (const match of body.matchAll(/[。！？!?]+[”’」』）"]*|\.+(?=\s|$)|[\r\n\u2028\u2029]+|$/gu)) {
      const end = match.index! + match[0].length
      const part = body.slice(cursor, end)
      const from = cursor + part.length - part.trimStart().length
      cursor = end
      const sentence = part.trim()
      if (!validExampleText(sentence) || !/[\p{L}\p{N}]/u.test(sentence)) continue
      const to = from + sentence.length, last = to === length
      const local = clip(edits, from, to, last)
      if (body !== p.original && !retainsDictation(sentence, local)) continue
      result.push({ text: sentence, source: p.source, edits: local, restored: clip(restored, from, to, last) })
      if (result.length === 24) return result
    }
  }
  return result
}

/** One instance per composer. Stage system writes until the editor confirms the exact resulting draft. */
export function createDictationTracker() {
  let draft: Draft = { text: '', passages: [] }
  let pending: Draft | undefined

  function clear() {
    draft = { text: '', passages: [] }
    pending = undefined
  }

  function sync(text: string) {
    if (text === draft.text) return
    if (pending) {
      draft = pending.text === text ? pending : { text, passages: [] }
      pending = undefined
    } else {
      draft = { text, passages: manualEdit(draft, text) }
    }
  }

  function validRange(start: number, end: number) {
    return Number.isSafeInteger(start) && Number.isSafeInteger(end) && start >= 0 && end >= start
      && end <= draft.text.length && boundary(draft.text, start) && boundary(draft.text, end)
  }

  function stage(start: number, end: number, text: string, passage?: Passage) {
    pending = undefined
    if (!validRange(start, end)) {
      draft.passages = []
      return
    }
    const next = draft.text.slice(0, start) + text + draft.text.slice(end)
    if (next === draft.text) return
    const delta = next.length - draft.text.length
    const before = draft.passages.filter(p => p.end <= start)
    const after = draft.passages.filter(p => p.start >= end).map(p => ({ ...p, start: p.start + delta, end: p.end + delta }))
    if (passage && text.trim() && passage.original.trim()) before.push(passage)
    pending = { text: next, passages: [...before, ...after] }
  }

  function insert(start: number, end: number, text: string, original: string, polished: boolean) {
    stage(start, end, text, { start, end: start + text.length, original, delivered: text, reviewed: text,
      source: polished ? 'polished' : 'raw' })
  }

  function replace(start: number, end: number, text: string, kind: 'polish' | 'toggle') {
    if (kind === 'toggle' && validRange(start, end)) {
      // A switch may replace just the changed word, or a merged passage that
      // also includes untouched raw recordings. Preserve their source labels.
      const changeInRange = change(draft.text.slice(start, end), text)
      const owners = draft.passages.filter(p => p.source === 'polished'
        && p.start <= start + changeInRange.first && start + changeInRange.end <= p.end)
      const owner = owners[0]
      if (owners.length === 1) {
        const current = draft.text.slice(owner.start, owner.end)
        const startInOwner = start + changeInRange.start - owner.start
        const endInOwner = start + changeInRange.end - owner.start
        if (startInOwner < 0 || endInOwner > current.length) return stage(start, end, text)
        const next = current.slice(0, startInOwner) + changeInRange.to + current.slice(endInOwner)
        const reviewed = rebaseReviewed(owner, current, next)
        if (reviewed !== undefined) {
          return stage(owner.start, owner.end, next, { ...owner, end: owner.start + next.length, reviewed })
        }
      }
    }
    // Continuous recordings may be reviewed in a single operation. Any gap
    // would also claim typed text, so drop the affected passages in that case.
    const group = draft.passages.filter(p => p.start >= start && p.end <= end)
    if (group[0]?.start !== start || group.at(-1)?.end !== end
      || group.some((p, i) => i && group[i - 1].end !== p.start)) return stage(start, end, text)
    if (kind === 'polish') return insert(start, end, text, draft.text.slice(start, end), true)
    if (group.some(p => p.source !== 'polished' || p.reviewed !== draft.text.slice(p.start, p.end))) {
      return stage(start, end, text)
    }
    stage(start, end, text, { start, end: start + text.length, source: 'polished', reviewed: text,
      original: group.map(p => p.original).join(''), delivered: group.map(p => p.delivered).join('') })
  }

  function finish(text: string): Candidate[] {
    try {
      const sent = pending?.text.trim() === text.trim() ? pending : draft
      return sent.text.trim() === text.trim() ? collect(sent) : []
    } finally {
      clear()
    }
  }

  return { sync, insert, replace, finish, clear }
}

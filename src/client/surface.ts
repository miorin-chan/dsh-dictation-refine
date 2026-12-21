import { passageMarks, type PassageDiff, type PassageMark } from '@miorin/dsh-voice-dictation/refinement'
import { ATOM, projectNativeDraft, type NativeDraft } from '../lib/passage.js'

interface Leaf { readonly node: Text; readonly start: number; readonly end: number }
export type MarkRanges = ReadonlyMap<PassageMark, Range>

export function editorNear(anchor: Element | null): HTMLElement | undefined {
  return anchor?.closest('[data-composer-card]')?.querySelector<HTMLElement>('[data-composer-input]') ?? undefined
}

// DSH 0.3.0-rc.4 has no decoration API for the composer. Read its DOM to find browser
// Ranges for insertText offsets, and never change Lexical's nodes or selection.
function readLeaves(editor: HTMLElement) {
  const leaves: Leaf[] = []
  let text = ''
  function visit(node: Node) {
    if (node instanceof Text) {
      leaves.push({ node, start: text.length, end: text.length + node.data.length })
      text += node.data
    } else if (!(node instanceof HTMLElement)) return
    else if (node.matches('[data-composer-chip],[data-composer-quote],[data-composer-command]')) text += ATOM
    // Lexical places a BR that is not in the document at the end of an empty or broken line.
    else if (node.tagName === 'BR') text += node.nextSibling ? '\n' : ''
    else node.childNodes.forEach(visit)
  }
  editor.childNodes.forEach((block, index) => {
    if (index) text += '\n'
    visit(block)
  })
  return { leaves, text }
}

/** Browser ranges for every visible edit, or none when the DOM and the draft disagree up to the passage end. */
export function markRanges(editor: HTMLElement, state: NativeDraft,
  passage: { readonly start: number; readonly end: number; readonly diff: PassageDiff }): MarkRanges {
  const ranges = new Map<PassageMark, Range>()
  const { leaves, text } = readLeaves(editor)
  const { start, end, diff } = passage
  if (projectNativeDraft(state)?.text.slice(0, end) !== text.slice(0, end)) return ranges
  for (const mark of passageMarks(diff)) {
    const from = start + mark.start, to = start + mark.end
    const first = leaves.find(leaf => leaf.end > from), last = leaves.find(leaf => leaf.end >= to)
    if (!first || !last || first.start > from || last.start >= to) continue
    const range = editor.ownerDocument.createRange()
    range.setStart(first.node, from - first.start)
    range.setEnd(last.node, to - last.start)
    ranges.set(mark, range)
  }
  return ranges
}

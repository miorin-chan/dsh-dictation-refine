import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import type { PassageMark } from '@miorin/dsh-voice-dictation/refinement'
import type { RefinementMessages } from '@miorin/dsh-voice-dictation/refinement-react'
import type { MarkRanges } from './surface.js'

const styles = (name: string) => `
::highlight(${name}-changed) { background-color: color-mix(in srgb, var(--dsw-alias-state-success-primary) 20%, transparent) }
::highlight(${name}-removed) { text-decoration: underline dotted 2px var(--dsw-alias-state-error-primary) }
::highlight(${name}-restored) { text-decoration: underline dashed 1px var(--dsw-alias-label-secondary) }
.dr-edit { position: fixed; inset: auto; margin: 0; border: 0; border-radius: 10px; padding: 7px 10px; pointer-events: none;
  max-width: min(360px, calc(100vw - 16px)); max-height: 40vh; overflow: hidden; white-space: pre-wrap; overflow-wrap: anywhere;
  font-size: 13.5px; line-height: 20px; color: var(--dsw-alias-label-primary); background: var(--dsw-alias-bg-layer-2);
  box-shadow: var(--dsw-elevation-prominent) }
.dr-edit del { color: var(--dsw-alias-state-error-primary); text-decoration: line-through }
.dr-edit ins { color: var(--dsw-alias-state-success-primary); text-decoration: none }
.dr-edit small { font-size: 12px; color: var(--dsw-alias-label-secondary) }
`

function kindOf({ restored, beside }: PassageMark) {
  return restored ? 'restored' : beside ? 'removed' : 'changed'
}

function rectAt(range: Range, x: number, y: number) {
  return Array.from(range.getClientRects()).find(r => x >= r.left && x <= r.right && y >= r.top && y <= r.bottom)
}

function Preview({ mark, messages: m }: { mark: PassageMark; messages: Readonly<RefinementMessages> }) {
  const { before, after, restored } = mark
  const note = !before ? m.added : !after ? m.removed : ''
  return <>
    {note && <small>{note} </small>}
    {restored ? after && <ins>{after}</ins> : before && <del>{before}</del>}
    <div><small>{restored ? m.reapplyEdit : m.restoreEdit}</small></div>
  </>
}

/**
 * Mark edits on the composer's own text. Highlights add no nodes, and the preview sits in the
 * top layer without taking the pointer, so typing, dragging and selecting stay native.
 */
export function InlineDiff({ editor, ranges, toggle, messages, disabled }: {
  editor: HTMLElement
  ranges: MarkRanges
  toggle: (index: number) => void
  messages: Readonly<RefinementMessages>
  disabled: boolean
}) {
  const name = 'dictation-refine-' + useId().replace(/[^\w-]/g, '')
  const card = useRef<HTMLDivElement>(null)
  // Follow the edit by its position, so a click updates the open preview.
  const [hit, setHit] = useState<{ index: number; x: number; y: number }>()
  const shown = hit && [...ranges].find(([mark]) => mark.index === hit.index)

  useLayoutEffect(() => {
    if (typeof Highlight === 'undefined' || !CSS.highlights) return
    const kinds = ['changed', 'removed', 'restored'] as const
    for (const kind of kinds) {
      CSS.highlights.set(`${name}-${kind}`, new Highlight(...[...ranges].flatMap(([mark, range]) => kindOf(mark) === kind ? [range] : [])))
    }
    return () => { for (const kind of kinds) CSS.highlights.delete(`${name}-${kind}`) }
  }, [name, ranges])

  useEffect(() => {
    let timer: number | undefined
    const markAt = (x: number, y: number) => [...ranges].find(([, range]) => rectAt(range, x, y))?.[0]
    const hide = () => { window.clearTimeout(timer); setHit(undefined) }
    function move({ clientX: x, clientY: y, pointerType, buttons }: PointerEvent) {
      if (pointerType !== 'mouse') return
      window.clearTimeout(timer)
      if (buttons) return
      const mark = markAt(x, y)
      timer = window.setTimeout(() => setHit(mark && { index: mark.index, x, y }), mark ? 120 : 60)
    }
    function click(event: MouseEvent) {
      if (disabled || event.button || event.shiftKey || event.metaKey || event.ctrlKey || event.altKey) return
      // A drag ends in a click too. The selection a double click makes is not one the user asked for.
      if (event.detail < 2 && !editor.ownerDocument.getSelection()?.isCollapsed) return
      const mark = markAt(event.clientX, event.clientY)
      if (mark) toggle(mark.index)
    }
    const events = new AbortController()
    const { signal } = events
    editor.addEventListener('pointermove', move, { signal })
    editor.addEventListener('pointerleave', hide, { signal })
    editor.addEventListener('click', click, { signal })
    editor.addEventListener('keydown', hide, { signal })
    window.addEventListener('resize', hide, { signal })
    window.addEventListener('scroll', hide, { signal, capture: true })
    return () => { window.clearTimeout(timer); events.abort() }
  }, [editor, ranges, toggle, disabled])

  useLayoutEffect(() => {
    const node = card.current
    if (!node || !hit || !shown || typeof node.showPopover !== 'function') return
    node.showPopover()
    const [, range] = shown
    const rect = rectAt(range, hit.x, hit.y) ?? range.getClientRects()[0] ?? range.getBoundingClientRect()
    const { width, height } = node.getBoundingClientRect()
    node.style.left = `${Math.max(8, Math.min(rect.left, innerWidth - width - 8))}px`
    node.style.top = `${rect.top > height + 12 ? rect.top - height - 5 : rect.bottom + 5}px`
    return () => node.hidePopover()
  }, [hit, shown?.[0], shown?.[1]])

  return <>
    <style>{styles(name)}</style>
    {shown && <div ref={card} role="tooltip" className="dr-edit" popover="manual"><Preview mark={shown[0]} messages={messages} /></div>}
  </>
}

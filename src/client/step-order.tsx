import { createContext, useCallback, useContext, useLayoutEffect, useRef, useState, type PointerEvent } from 'react'
import type { PipelineSpec } from '@miorin/text-morphisms/core'
import type { UI } from './settings.js'

export const StepOrder = createContext<{
  spec: PipelineSpec
  hint: string
  onChange(next: PipelineSpec): void
} | null>(null)

function scrollParent(element: HTMLElement) {
  for (let parent = element.parentElement; parent; parent = parent.parentElement) {
    if (parent.scrollHeight > parent.clientHeight && /auto|scroll/.test(getComputedStyle(parent).overflowY)) return parent
  }
  return document.documentElement
}

// Keep the editor's controlled order intact during the gesture. Only the rows' visual offsets change.
function beginDrag(event: PointerEvent<HTMLButtonElement>, row: HTMLElement) {
  const handle = event.currentTarget
  const track = row.parentElement!
  const rows = Array.from(track.querySelectorAll<HTMLElement>(':scope > [data-node-id]'))
  const from = rows.indexOf(row)
  const bounds = rows.map(item => item.getBoundingClientRect())
  const source = bounds[from]
  const scroller = scrollParent(track)
  const initialTop = track.getBoundingClientRect().top
  const { pointerId, clientY: start } = event
  let y = start
  let target = from
  let frame = 0

  function preview() {
    const delta = y - start + initialTop - track.getBoundingClientRect().top
    const offset = Math.max(bounds[0].top - source.top, Math.min(bounds.at(-1)!.bottom - source.bottom, delta))
    row.style.setProperty('--dr-offset', `${offset}px`)
    // Use the leading edge in either direction so short and multiline steps trade places smoothly.
    let next = from
    for (const [i, rect] of bounds.entries()) {
      const middle = rect.top + rect.height / 2
      if (i < from && source.top + offset < middle) next--
      if (i > from && source.bottom + offset > middle) next++
    }
    if (target === next && row.hasAttribute('data-dragging')) return
    target = next
    row.dataset.dragging = ''
    rows.forEach((item, i) => {
      const shift = i >= target && i < from ? 1 : i <= target && i > from ? -1 : 0
      if (i !== from) item.style.setProperty('--dr-offset', `${shift * source.height}px`)
      item.style.setProperty('--dr-order', `"${(i === from ? target : i + shift) + 1}"`)
    })
  }

  function scroll() {
    frame = 0
    const rect = scroller.getBoundingClientRect()
    const top = Math.max(0, rect.top)
    const bottom = Math.min(window.innerHeight, rect.bottom)
    const speed = Math.max(-12, Math.min(12, Math.min(0, y - top - 36) + Math.max(0, y - bottom + 36)))
    const before = scroller.scrollTop
    if (speed && (speed < 0 ? target > 0 : target < rows.length - 1)) scroller.scrollTop += speed
    if (scroller.scrollTop !== before) {
      preview()
      frame = requestAnimationFrame(scroll)
    }
  }

  try {
    handle.setPointerCapture(pointerId)
  } catch {
    // The pointer may already have ended while the editor was gaining focus.
    return null
  }
  return {
    pointerId,
    from,
    move(clientY: number) {
      if (!row.hasAttribute('data-dragging') && Math.abs(clientY - start) < 4) return
      y = clientY
      preview()
      if (!frame) frame = requestAnimationFrame(scroll)
    },
    finish() {
      cancelAnimationFrame(frame)
      try {
        if (handle.hasPointerCapture(pointerId)) handle.releasePointerCapture(pointerId)
      } catch { /* The browser already released the pointer. */ }
      delete row.dataset.dragging
      for (const item of rows) {
        item.style.removeProperty('--dr-offset')
        item.style.removeProperty('--dr-order')
      }
      return target
    },
  }
}

export function createStepHandle({ Button, IconDragDotsFillRegular, Tooltip }: UI) {
  return function StepHandle({ menuLabel }: { menuLabel: string }) {
    const order = useContext(StepOrder)
    const drag = useRef<ReturnType<typeof beginDrag>>(null)
    const restoreFocus = useRef<HTMLButtonElement | null>(null)
    const [announcement, announce] = useState('')
    const nodes = order?.spec.nodes
    // A save response can replace the array mid-drag while keeping the same rows in order.
    const sequence = JSON.stringify(nodes?.map(node => node.id))

    const endDrag = useCallback(function stopDrag() {
      const active = drag.current
      if (!active) return
      drag.current = null
      window.removeEventListener('blur', stopDrag)
      return active.finish()
    }, [])
    useLayoutEffect(() => {
      const handle = restoreFocus.current
      if (handle) {
        restoreFocus.current = null
        handle.focus({ preventScroll: true })
        handle.scrollIntoView({ block: 'nearest' })
      }
      return () => { endDrag() }
    }, [sequence, endDrag])
    if (!order || !nodes || nodes.length < 2) return null

    // PipelineEditor names its menu "<localized action>: <step>".
    const name = menuLabel.replace(/^[^:]+: /, '')
    const move = (from: number, to: number, keyboard?: HTMLButtonElement) => {
      if (from < 0 || to === from || to < 0 || to >= nodes.length) return
      const next = [...nodes]
      const [step] = next.splice(from, 1)
      next.splice(to, 0, step)
      if (keyboard) {
        restoreFocus.current = keyboard
        announce(`${name} · ${to + 1} / ${nodes.length}`)
      }
      order.onChange({ ...order.spec, nodes: next })
    }
    function interrupt(event: PointerEvent<HTMLButtonElement>) {
      if (drag.current?.pointerId === event.pointerId) endDrag()
    }
    const grip = <Button size="sm" variant="ghost" className="dr-grip"
      aria-label={`${order.hint} · ${name}`} aria-keyshortcuts="ArrowUp ArrowDown"
      onPointerDown={event => {
        if (!event.isPrimary || event.button !== 0 || drag.current) return
        const row = event.currentTarget.closest<HTMLElement>('[data-node-id]')
        if (!row) return
        event.currentTarget.focus({ preventScroll: true })
        drag.current = beginDrag(event, row)
        if (drag.current) window.addEventListener('blur', endDrag)
      }}
      onPointerMove={event => {
        if (drag.current?.pointerId === event.pointerId) drag.current.move(event.clientY)
      }}
      onPointerUp={event => {
        const active = drag.current
        if (!active || active.pointerId !== event.pointerId) return
        const to = endDrag()
        if (to !== undefined) move(active.from, to)
      }}
      onPointerCancel={interrupt} onLostPointerCapture={interrupt} onBlur={endDrag}
      onKeyDown={event => {
        if (event.key === 'Escape' && drag.current) {
          event.preventDefault()
          event.stopPropagation()
          endDrag()
        }
        if (drag.current || (event.key !== 'ArrowUp' && event.key !== 'ArrowDown')) return
        event.preventDefault()
        event.stopPropagation()
        const id = event.currentTarget.closest<HTMLElement>('[data-node-id]')?.dataset.nodeId
        const from = nodes.findIndex(node => node.id === id)
        move(from, from + (event.key === 'ArrowUp' ? -1 : 1), event.currentTarget)
      }}>
      <IconDragDotsFillRegular size={16} />
    </Button>
    return <>
      <Tooltip label={order.hint} portal side="top" delayMs={400}>{grip}</Tooltip>
      <span className="dr-order-status" role="status">{announcement}</span>
    </>
  }
}

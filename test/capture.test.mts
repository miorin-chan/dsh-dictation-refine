import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { createCapture } from '../lib/capture.js'
import { createPassage } from '../lib/passage.js'
import { defaults } from '../lib/preferences.js'

function store<T>(value: T) {
  const listeners = new Set<() => void>()
  return {
    getSnapshot: () => value,
    subscribe(fn: () => void) { listeners.add(fn); return () => listeners.delete(fn) },
    publish(next: T) { value = next; for (const fn of listeners) fn() },
    listeners,
  }
}

const original = '把绘画作品发到当前绘画里。'
const refined = '把绘画作品发到当前会话里。'
function setup(t: TestContext, mode = 'auto', enabled = true) {
  const prefix = '不应保存的前言。'
  const input = store({ draft: prefix, draftRev: 1, phase: 'plain', occurrences: [] })
  const nodes = new Map()
  const chat = store({ nodes, order: [] as string[] })
  const echoes: { requestId: string; text: string }[] = []
  const saved: unknown[] = []
  const capture = createCapture(input, () => echoes, chat, batch => saved.push(...batch), async () => enabled)
  const editor = {
    captureInsertion() {
      const { draftRev, draft } = input.getSnapshot()
      return { draftRev, start: draft.length, end: draft.length }
    },
    insertText(text: string, { start, end, draftRev }: ReturnType<typeof editor.captureInsertion>) {
      const { draft } = input.getSnapshot()
      if (draftRev !== input.getSnapshot().draftRev) return false
      change(draft.slice(0, start) + text + draft.slice(end))
      return true
    },
  }
  const passage = createPassage('session', editor, async () => ({ ok: true, value: { text: original } }),
    key => key, () => 'ws', capture)
  function change(draft: string) {
    input.publish({ ...input.getSnapshot(), draft, draftRev: input.getSnapshot().draftRev + 1, phase: 'plain' })
    passage.sync(input.getSnapshot(), false)
  }
  t.after(() => { capture.clear(); passage.clear(); Reflect.deleteProperty(globalThis, 'document') })
  Object.defineProperty(globalThis, 'document', { value: { baseURI: 'http://fixture/' }, configurable: true })
  t.mock.method(globalThis, 'fetch', async (url: string | URL) => Response.json(new URL(String(url)).pathname.endsWith('/plan')
    ? { revision: 1, preferences: { ...defaults, mode, target: 'apple' } }
    : { status: 'polished', text: refined, items: [] }))
  async function dictate() {
    passage.suspend()
    const result = await passage.transcribe({}, t.signal)
    assert.ok(result.ok)
    editor.insertText(result.value.text, editor.captureInsertion())
  }
  function send(id?: string) {
    const snapshot = input.getSnapshot()
    input.publish({ ...snapshot, phase: 'sending' })
    if (id) echoes.push({ requestId: id, text: snapshot.draft })
    change(id ? '' : snapshot.draft)
    return snapshot.draft
  }
  function durable(id: string, text: string, kind = 'user') {
    nodes.set(id, { kind, data: { source: { kind: 'user', rpcId: id }, messageId: id, content: [{ type: 'text', text }] } })
    chat.publish({ nodes, order: [...nodes.keys()] })
  }
  return { dictate, send, durable, capture, passage, input, chat, change, prefix, saved, echoes }
}

test('manual polish followed by a user correction records only the sent sentence and corrected range', async t => {
  const f = setup(t, 'manual')
  await f.dictate()
  await f.passage.apply()
  assert.equal(f.input.getSnapshot().draft, f.prefix + refined)
  f.passage.review(false)
  const text = refined.replace('当前', '这个')
  f.change(f.prefix + text)
  const sent = f.send('accepted')
  assert.deepEqual(f.saved, [])
  f.durable('other', sent)
  assert.deepEqual(f.saved, [])
  f.durable('accepted', sent)
  await t.waitFor(() => assert.equal(f.saved.length, 1))
  assert.deepEqual(f.saved, [{ text, edits: [[7, 9]], restored: [], source: 'polished' }])
  assert.equal(f.chat.listeners.size + f.input.listeners.size, 0)
})

test('switch back and manual correction survive a refused submission and a steering retry', async t => {
  const f = setup(t)
  await f.dictate()
  f.passage.toggleEdit()
  assert.equal(f.input.getSnapshot().draft, f.prefix + original)
  f.send()
  const text = original.replace('发到', '寄到')
  f.change(f.prefix + text)
  f.durable('ok', f.prefix + text, 'steering')
  f.send('ok')
  await t.waitFor(() => assert.equal(f.saved.length, 1))
  assert.deepEqual(f.saved, [{ text, edits: [[5, 6]], restored: [[9, 11]], source: 'polished' }])
})

test('raw mode, repeated text, queue removal, unrelated and edited deliveries', async t => {
  const f = setup(t, 'raw')
  await f.dictate()
  const first = f.send('removed')
  f.echoes.length = 0
  f.durable('unrelated', first)
  await f.dictate()
  f.durable('edited', f.send('edited') + ' changed')
  await f.dictate()
  f.durable('kept', f.send('kept'))
  await t.waitFor(() => assert.equal(f.saved.length, 1))
  assert.deepEqual(f.saved, [{ text: original, edits: [], restored: [], source: 'raw' }])
  f.capture.clear()
  f.durable('removed', first)
  assert.equal(f.saved.length, 1)
})

test('disabled capture, clearing drafts, and session teardown cannot collect', async t => {
  const f = setup(t, 'auto', false)
  await f.dictate()
  assert.equal(f.input.listeners.size, 0)
  f.durable('disabled', f.send('disabled'))
  assert.equal(f.saved.length, 0)
})

test('abandoned draft and late confirmation after disposal do not save anything', async t => {
  const f = setup(t)
  await f.dictate()
  f.change('')
  f.change(refined)
  f.durable('typed', f.send('typed'))
  await f.dictate()
  f.durable('late', f.send('late'))
  f.capture.clear()
  await delay(15)
  assert.deepEqual(f.saved, [])
})

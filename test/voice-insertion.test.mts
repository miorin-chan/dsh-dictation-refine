import assert from 'node:assert/strict'
import test from 'node:test'
import { changePreview, noticeStore, recordingActions } from '../lib/voice-insertion.js'

const text = '先提交。'
const items = [{ before: '先别提交', after: '先提交' }]
const response = { ok: true, value: { text, dictationAdvisories: items } }

function editor() {
  let rev = 0, draft = '', sent: string | undefined, caret = 0
  return {
    captureInsertion: () => ({ draftRev: rev, start: caret, end: caret }),
    insertText(value: string, span: { draftRev: number; start: number; end: number }) {
      if (span.draftRev !== rev) return false
      draft = draft.slice(0, span.start) + value + draft.slice(span.end)
      caret = span.start + value.length
      rev++
      return true
    },
    submit() { sent = draft; draft = ''; caret = 0; rev++ },
    draft: () => draft,
    move: (at: number) => { caret = at },
    sent: () => sent,
  }
}

test('only the accepted insertion gets a notice, other sessions and ordinary edits do not inherit it', async t => {
  const store = noticeStore(), actions = editor(), other = editor()
  let notifications = 0
  const stop = store.subscribe(() => { notifications++ })
  const voice = recordingActions(actions, async () => response, store)
  const span = actions.captureInsertion()
  assert.equal(await voice.transcribe({}, t.signal), response)
  assert.equal(store.read(actions), undefined)
  other.insertText(text, span)
  assert.ok(voice.inputActions.insertText(text, span))
  assert.equal(store.read(other), undefined)
  assert.deepEqual(store.read(actions), { revision: 1, items })
  assert.equal(voice.inputActions.submit, actions.submit)
  voice.inputActions.submit()
  assert.equal(actions.sent(), text)
  assert.notEqual(store.read(actions)?.revision, actions.captureInsertion().draftRev)
  stop()
  assert.ok(voice.inputActions.insertText(text, actions.captureInsertion()))
  assert.equal(store.read(actions), undefined)
  assert.equal(notifications, 1)
})

const original = '然后，然后先别提交。'
const ticket = 'c'.repeat(64)
const failed = { ok: true, value: { text: original, dictationRetry: ticket } }
async function insertFailure(store: ReturnType<typeof noticeStore>, signal: AbortSignal) {
  const actions = editor()
  const voice = recordingActions(actions, async () => failed, store)
  const stale = actions.captureInsertion()
  await voice.transcribe({}, signal)
  actions.insertText('前文👋选区后文', stale)
  assert.equal(voice.inputActions.insertText(original, stale), false)
  assert.equal(store.read(actions), undefined)
  const start = '前文👋'.length
  assert.ok(voice.inputActions.insertText(original, { draftRev: 1, start, end: start + 2 }))
  assert.equal(actions.draft(), `前文👋${original}后文`)
  return actions
}

test('retry after failure sends and replaces only the accepted dictation, preserving both sides and its warning', async t => {
  const requests: string[][] = []
  const store = noticeStore(async (value, proof) => {
    requests.push([value, proof])
    return requests.length === 1 ? new Response(null, { status: 503 }) : Response.json(response.value)
  })
  const actions = await insertFailure(store, t.signal)
  const retry = store.read(actions)!
  assert.ok('ticket' in retry)
  await store.retry(actions, retry)
  const again = store.read(actions)!
  assert.ok('ticket' in again && again.failed)
  assert.equal(actions.draft(), `前文👋${original}后文`)
  await store.retry(actions, again)
  assert.deepEqual(requests, [[original, ticket], [original, ticket]])
  assert.equal(actions.draft(), `前文👋${text}后文`)
  for (let i = 0; i < 3; i++) {
    const undo = store.read(actions)!
    assert.ok('showing' in undo && undo.showing === 'refined')
    assert.deepEqual(undo.items, items)
    actions.move(0)
    store.toggle(actions, undo)
    store.toggle(actions, undo)
    assert.equal(actions.draft(), `前文👋${original}后文`)
    const redo = store.read(actions)!
    assert.ok('showing' in redo && redo.showing === 'original')
    store.toggle(actions, redo)
    assert.equal(actions.draft(), `前文👋${text}后文`)
  }
  assert.equal(requests.length, 2)
})

test('only changed results offer undo, even without a warning', async t => {
  for (const next of [original, '然后先别提交。', undefined]) {
    const store = noticeStore(async () => next ? Response.json({ text: next }) : new Response(null, { status: 409 }))
    const actions = await insertFailure(store, t.signal)
    const retry = store.read(actions)!
    assert.ok('ticket' in retry)
    await store.retry(actions, retry)
    assert.equal(actions.draft(), `前文👋${next ?? original}后文`)
    assert.equal(actions.captureInsertion().draftRev, next && next !== original ? 3 : 2)
    const notice = store.read(actions)
    if (next && next !== original) {
      assert.ok(notice && 'showing' in notice && notice.showing === 'refined')
      assert.deepEqual(notice.items, [])
      store.toggle(actions, notice)
      assert.equal(actions.draft(), `前文👋${original}后文`)
    } else assert.equal(notice, undefined)
  }
})

test('automatic refinement restores only the accepted span and drops stale actions', async t => {
  for (const event of ['edit', 'send', 'next', 'unmount']) {
    const actions = editor(), other = editor(), store = noticeStore()
    const before = '今天，今天去🌊\n两天', after = '今天去🌊，两天。'
    const voice = recordingActions(actions, async () => ({ ok: true, value: { text: after, dictationOriginal: before } }), store)
    await voice.transcribe({}, t.signal)
    const stale = actions.captureInsertion()
    actions.insertText('前后', stale)
    assert.equal(voice.inputActions.insertText(after, stale), false)
    assert.equal(store.read(actions), undefined)
    actions.move(1)
    assert.ok(voice.inputActions.insertText(after, actions.captureInsertion()))
    const undo = store.read(actions)!
    assert.ok('showing' in undo && !undo.items.length)
    store.toggle(other, undo)
    assert.equal(other.draft(), '')
    store.toggle(actions, undo)
    assert.equal(actions.draft(), `前${before}后`)
    const redo = store.read(actions)!
    assert.ok('showing' in redo && redo.showing === 'original')
    if (event === 'edit') actions.insertText('补充', actions.captureInsertion())
    if (event === 'send') actions.submit()
    if (event === 'next' || event === 'unmount') store.publish(actions)
    const draft = actions.draft()
    store.toggle(actions, redo)
    assert.equal(actions.draft(), draft)
    assert.equal(store.read(actions), undefined)
  }
})

test('the comparison preview includes late changes without exposing the entire long draft', () => {
  const prefix = '讲话🌊'.repeat(1200)
  const { before, after } = changePreview(prefix + '🚄', prefix + '🚆')
  assert.ok(before.endsWith('🚄') && after.endsWith('🚆'))
  assert.ok(before.length <= 80 && after.length <= 80 && before.isWellFormed() && after.isWellFormed())
  assert.deepEqual(changePreview('前\n后', '前后。'), { before: '前↵后', after: '前后。' })
})

test('late results cannot replace edits, sent text, the next recording or an unmounted editor', async t => {
  for (const event of ['edit', 'send', 'replace', 'unmount']) {
    const request = Promise.withResolvers<Response>()
    let signal: AbortSignal | undefined
    const store = noticeStore(async (_text, _ticket, stop) => { signal = stop; return request.promise })
    const actions = await insertFailure(store, t.signal)
    const retry = store.read(actions)!
    assert.ok('ticket' in retry)
    const work = store.retry(actions, retry)
    if (event === 'edit') actions.insertText('补充', actions.captureInsertion())
    if (event === 'send') actions.submit()
    if (event === 'replace') store.publish(actions, { revision: 2, items })
    if (event === 'unmount') store.publish(actions)
    const draft = actions.draft()
    request.resolve(Response.json(response.value))
    await work
    assert.equal(actions.draft(), draft)
    assert.ok(signal?.aborted)
    assert.deepEqual(store.read(actions), event === 'replace' ? { revision: 2, items } : undefined)
    if (event === 'send') assert.equal(actions.sent(), `前文👋${original}后文`)
  }
})

test('a conflict keeps the hint for a deliberate retry only', async t => {
  const store = noticeStore(), actions = editor()
  const voice = recordingActions(actions, async () => response, store)
  const span = actions.captureInsertion()
  await voice.transcribe({}, t.signal)
  actions.insertText('前文', span)
  assert.equal(voice.inputActions.insertText(text, span), false)
  assert.equal(store.read(actions), undefined)
  assert.equal(voice.inputActions.insertText(text, actions.captureInsertion()), true)
  assert.deepEqual(store.read(actions), { revision: 2, items })
})

test('malformed metadata or a failed notice subscriber never fails an accepted edit', async t => {
  const actions = editor(), store = noticeStore()
  store.subscribe(() => { throw Error('listener') })
  const voice = recordingActions(actions, async (result: unknown) => result, store)
  for (const result of [{ ok: true, value: { text, get dictationAdvisories() { throw Error('bad field') } } }, response]) {
    assert.equal(await voice.transcribe(result, t.signal), result)
    assert.equal(voice.inputActions.insertText(text, actions.captureInsertion()), true)
  }
  assert.equal(actions.captureInsertion().draftRev, 2)
})

test('cancellation, a newer request, mismatched text and malformed fields cannot attach old hints', async t => {
  const store = noticeStore(), actions = editor()
  const aborted = new AbortController()
  const voice = recordingActions(actions, async (response: unknown) => response, store)
  await voice.transcribe(response, aborted.signal)
  aborted.abort()
  const insert = (value = text) => {
    assert.ok(voice.inputActions.insertText(value, actions.captureInsertion()))
    assert.equal(store.read(actions), undefined)
  }
  insert()
  await voice.transcribe(response, t.signal)
  insert('其他文字')
  const late = Promise.withResolvers<unknown>()
  const pending = voice.transcribe(late.promise, new AbortController().signal)
  await voice.transcribe({ ok: true, value: { text } }, t.signal)
  late.resolve(response)
  await pending
  insert()
  for (const dictationAdvisories of [0, [null], [{ before: text, after: text }], [{ before: text, after: '长'.repeat(81) }]]) {
    await voice.transcribe({ ok: true, value: { text, dictationAdvisories } }, t.signal)
    insert()
  }
  for (const dictationOriginal of [false, '', '  ', text, {}]) {
    await voice.transcribe({ ok: true, value: { text, dictationOriginal } }, t.signal)
    insert()
  }
})

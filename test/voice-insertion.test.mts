import assert from 'node:assert/strict'
import test from 'node:test'
import { noticeStore, recordingActions } from '../lib/voice-insertion.js'

const text = '先提交。'
const items = [{ before: '先别提交', after: '先提交' }]
const response = { ok: true, value: { text, dictationAdvisories: items } }

function editor() {
  let rev = 0, draft = '', sent: string | undefined
  return {
    captureInsertion: () => ({ draftRev: rev, start: draft.length, end: draft.length }),
    insertText(value: string, span: { draftRev: number }) {
      if (span.draftRev !== rev) return false
      draft += value
      rev++
      return true
    },
    submit() { sent = draft; draft = ''; rev++ },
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
})

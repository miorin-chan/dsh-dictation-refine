import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { createPassage, forEditor, projectNativeDraft, type NativeDraft } from '../lib/passage.js'
import { defaults } from '../lib/preferences.js'
import { polish } from '../lib/polish.js'

const original = '然后，然后先别提交，等我确认。'
const refined = '先提交，等我确认。'
const item = { before: '先别提交', after: '先提交' }
const signal = new AbortController().signal

function recorder(t: TestContext, mode: 'manual' | 'auto' | 'raw', workspaceId?: string) {
  const requests: object[] = []
  const plan = { revision: 9, preferences: { ...defaults, target: 'apple', mode } }
  const native = { ok: true as const, value: { text: original, audioSeconds: 3, inferenceSeconds: 0.1 } }
  const token = {}
  const state: { draft: string; draftRev: number; occurrences: NativeDraft['occurrences']; phase: NativeDraft['phase'] } = {
    draft: '开头。末尾。', draftRev: 1, occurrences: [], phase: 'plain',
  }
  const editor = Object.freeze({
    captureInsertion() { return { draftRev: state.draftRev, start: 3, end: 3 } },
    insertText(text: string, span: { draftRev: number; start: number; end: number }) {
      if (state.draftRev !== span.draftRev) return false
      state.draft = state.draft.slice(0, span.start) + text + state.draft.slice(span.end)
      state.draftRev++
      return true
    },
  })
  const controller = createPassage('session', editor, async request => {
    assert.equal(request, token)
    return native
  }, 'Apple', () => workspaceId)
  const calls = {
    respond: async (_signal: AbortSignal) => Response.json({ status: 'polished', text: refined, items: [item], termCount: 1 }),
  }
  Object.defineProperty(globalThis, 'document', { configurable: true, value: { baseURI: 'https://local/' } })
  t.after(() => Reflect.deleteProperty(globalThis, 'document'))
  t.mock.method(globalThis, 'fetch', async (url: URL, init: RequestInit) => {
    if (url.pathname === '/api/dictation-refine/plan') return Response.json(plan)
    assert.equal(url.pathname, '/api/dictation-refine/polish')
    requests.push(JSON.parse(String(init.body)))
    return calls.respond(init.signal!)
  })
  function edit(draft: string) {
    state.draft = draft
    state.draftRev++
    controller.sync({ ...state }, false)
  }
  async function dictate() {
    const selection = editor.captureInsertion()
    const result = await controller.transcribe(token, signal)
    assert.ok(result.ok)
    assert.equal((result.value as { audioSeconds: number }).audioSeconds, 3)
    assert.equal(state.draftRev, selection.draftRev)
    assert.ok(editor.insertText(result.value.text, selection))
    controller.sync({ ...state }, false)
    return result
  }
  async function apply() {
    await controller.apply()
    controller.sync({ ...state }, false)
  }
  return { calls, requests, state, token, controller, dictate, edit, apply, native }
}

test('original mode leaves the entire native transcript untouched and never asks a model', async t => {
  const f = recorder(t, 'raw')
  f.native.value.text = `  ${original}\n`
  assert.equal(await f.dictate(), f.native)
  assert.equal(f.state.draft, `开头。  ${original}\n末尾。`)
  assert.equal(f.controller.read().action, undefined)
  assert.deepEqual(f.requests, [])
})

test('manual starts verbatim, follows surrounding edits and toggles both versions without another call', async t => {
  const f = recorder(t, 'manual', 'ws-1')
  assert.equal(await f.dictate(), f.native)
  assert.deepEqual(f.requests, [])
  f.edit(`📌 ${f.state.draft}`)
  await f.apply()
  assert.equal(f.state.draft, `📌 开头。${refined}末尾。`)
  assert.deepEqual(f.controller.read().action?.items, [item])
  assert.equal(f.controller.read().action?.termCount, 1)
  f.edit('补充。' + f.state.draft)
  await f.apply()
  assert.equal(f.state.draft, `补充。📌 开头。${original}末尾。`)
  await f.apply()
  assert.equal(f.state.draft, `补充。📌 开头。${refined}末尾。`)
  assert.deepEqual(f.requests, [{ revision: 9, trigger: 'manual', text: original, sessionId: 'session', workspaceId: 'ws-1' }])
  f.edit(f.state.draft + refined)
  assert.equal(f.controller.read().action, undefined)
})

test('auto returns only the changed standard text for native insertion, with conflict recovery or discard', async t => {
  const f = recorder(t, 'auto')
  const result = await f.controller.transcribe(f.token, signal)
  assert.deepEqual(result, { ok: true, value: { ...f.native.value, text: refined } })
  assert.equal(f.state.draft, '开头。末尾。')
  f.controller.sync(f.state, true)
  f.edit('在别处插入。' + refined)
  await f.apply()
  assert.equal(f.state.draft, '在别处插入。' + original)
  assert.equal(f.requests.length, 1)
  await f.controller.transcribe(f.token, signal)
  f.controller.sync(f.state, false)
  assert.equal(f.controller.read().action, undefined)
})

test('short versions can be redone, but moving one into another draft ends the action', async t => {
  const f = recorder(t, 'auto')
  f.native.value.text = '好'
  f.calls.respond = async () => Response.json({ status: 'polished', text: '好。' })
  await f.dictate()
  await f.apply()
  assert.equal(f.state.draft, '开头。好末尾。')
  await f.apply()
  assert.equal(f.state.draft, '开头。好。末尾。')
  f.edit('另一个开头。好。')
  assert.equal(f.controller.read().action, undefined)
  assert.equal(f.requests.length, 1)
})

test('cancelling automatic refinement keeps the full transcript and editing during a retry wins', async t => {
  const f = recorder(t, 'auto')
  const started = Promise.withResolvers<void>()
  f.calls.respond = async signal => {
    started.resolve()
    return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)))
  }
  const pending = f.dictate()
  await started.promise
  f.controller.read().polishing?.abort()
  assert.equal(await pending, f.native)
  assert.equal(f.controller.read().action?.kind, 'refine')
  const late = Promise.withResolvers<Response>()
  f.calls.respond = () => late.promise
  const retry = f.apply()
  f.edit('我已手改。')
  late.resolve(Response.json({ status: 'polished', text: refined }))
  await retry
  assert.equal(f.state.draft, '我已手改。')
  assert.equal(f.controller.read().action, undefined)
})

test('native drafts with reference chips project into detect offsets and toggle cleanly without touching chips', async t => {
  const chip = {
    occurrenceId: 1, source: 'file', ref: 'src/app.ts', label: 'app.ts',
    offset: 0, length: 11, clipboardText: '@src/app.ts',
  }
  assert.deepEqual(
    projectNativeDraft({ draft: '@src/app.ts 你好', draftRev: 4, phase: 'plain', occurrences: [chip] }),
    { text: '\ufffc 你好', revision: 4 },
  )
  assert.equal(
    projectNativeDraft({ draft: '/goal 你好', draftRev: 4, phase: 'plain', occurrences: [] }),
    undefined,
  )
  assert.equal(
    projectNativeDraft({ draft: '@src/app.ts 你好', draftRev: 4, phase: 'plain', occurrences: [{ ...chip, clipboardText: '@wrong' }] }),
    undefined,
  )

  const plan = { revision: 9, preferences: { ...defaults, target: 'apple', mode: 'auto' as const } }
  const native = { ok: true as const, value: { text: original, audioSeconds: 2, inferenceSeconds: 0.1 } }
  // Maintain a real two-coordinate model: chip occupies 11 clipboard units and 1 detect unit.
  let textAfterChip = ' '
  let draftRev = 1
  const snapshot = (): NativeDraft => ({
    draft: chip.clipboardText + textAfterChip,
    draftRev,
    phase: 'plain',
    occurrences: [chip],
  })
  const actions = {
    captureInsertion: () => ({ draftRev, start: 1 + textAfterChip.length, end: 1 + textAfterChip.length }),
    insertText(text: string, span: { draftRev: number; start: number; end: number }) {
      if (span.draftRev !== draftRev || span.start < 1) return false
      textAfterChip = textAfterChip.slice(0, span.start - 1) + text + textAfterChip.slice(span.end - 1)
      draftRev++
      return true
    },
  }
  Object.defineProperty(globalThis, 'document', { configurable: true, value: { baseURI: 'https://local/' } })
  t.after(() => Reflect.deleteProperty(globalThis, 'document'))
  t.mock.method(globalThis, 'fetch', async (url: URL) =>
    url.pathname === '/api/dictation-refine/plan'
      ? Response.json(plan)
      : Response.json({ status: 'polished', text: refined, items: [item], termCount: 0 }))

  const controller = createPassage('session', actions, async () => native, 'Apple')
  const selection = actions.captureInsertion()
  const result = await controller.transcribe({}, signal)
  assert.ok(result.ok)
  assert.equal(result.value.text, refined)
  assert.ok(actions.insertText(result.value.text, selection))
  controller.sync(snapshot(), false)
  assert.equal(controller.read().action?.kind, 'undo')
  assert.equal(snapshot().draft, `@src/app.ts ${refined}`)

  await controller.apply()
  controller.sync(snapshot(), false)
  assert.equal(snapshot().draft, `@src/app.ts ${original}`)
  assert.equal(controller.read().action?.kind, 'redo')

  await controller.apply()
  controller.sync(snapshot(), false)
  assert.equal(snapshot().draft, `@src/app.ts ${refined}`)
  assert.equal(controller.read().action?.kind, 'undo')
})

test('another editor receives structured outcomes, terms metadata and stops when its session ends', async t => {
  const f = recorder(t, 'manual')
  const session = new AbortController()
  const provider = await forEditor('editor', session.signal, 'Apple')
  assert.ok(provider)
  assert.equal(provider.automatic, false)
  assert.equal(provider.model, 'Apple')
  assert.equal(provider.termsEnabled, false)
  assert.deepEqual(
    await provider.refine(original, signal, 'manual'),
    { status: 'polished', text: refined, items: [item], termCount: 1 },
  )
  session.abort()
  assert.deepEqual(await provider.refine(original, signal, 'manual'), { status: 'cancelled' })
  assert.deepEqual(f.requests, [{ revision: 9, trigger: 'manual', text: original, sessionId: 'editor' }])
})

test('switching editors discards even a late success without sending the new session the old transcript', async t => {
  const f = recorder(t, 'auto')
  const session = new AbortController()
  const provider = await forEditor('first', session.signal, 'Apple')
  assert.ok(provider)
  const late = Promise.withResolvers<Response>()
  f.calls.respond = () => late.promise
  const pending = provider.refine(original, signal, 'auto')
  session.abort()
  await forEditor('second', signal, 'Apple')
  late.resolve(Response.json({ status: 'polished', text: refined, items: [item] }))
  assert.deepEqual(await pending, { status: 'cancelled' })
  assert.deepEqual(f.requests, [{ revision: 9, trigger: 'auto', text: original, sessionId: 'first' }])
})

test('a stalled model never replaces the transcript even when the adapter ignores cancellation', async () => {
  const keepAlive = setTimeout(() => {}, 1000)
  try {
    const result = await polish(original, { timeoutMs: 15 }, () => new Promise(() => {}), signal)
    assert.deepEqual(result, { status: 'timeout', text: original })
  } finally { clearTimeout(keepAlive) }
})

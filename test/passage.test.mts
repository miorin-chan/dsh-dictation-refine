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
  type Insert = typeof editor.insertText
  const calls: { insert: Insert; respond(signal: AbortSignal): Promise<Response> } = {
    insert: editor.insertText,
    respond: async () => Response.json({ status: 'polished', text: refined, items: [item], termCount: 1 }),
  }
  const actions = { ...editor, insertText: ((text, span) => calls.insert(text, span)) as Insert }
  const controller = createPassage('session', actions, async request => {
    assert.equal(request, token)
    return native
  }, 'Apple', () => workspaceId)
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
  function toggle(index: number) {
    controller.toggleEdit(index)
    controller.sync({ ...state }, false)
  }
  return { calls, requests, state, token, editor, controller, dictate, edit, apply, toggle, native }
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

test('switching one edit rewrites only that word and survives chips, surrounding edits and a locked composer', async t => {
  const f = recorder(t, 'manual')
  await f.dictate()
  await f.apply()
  const spans: { start: number; end: number; text: string }[] = []
  const insert = f.editor.insertText
  f.calls.insert = (text, span) => { spans.push({ text, start: span.start, end: span.end }); return insert(text, span) }
  const located = f.controller.locate()!
  assert.equal(f.state.draft.slice(located.start, located.end), refined)
  const edits = located.diff.flatMap((item, index) => item.kind === 'edit' ? [{ ...item, index }] : [])
  assert.deepEqual(edits.map(item => [item.before, item.after]), [['然后，然后', ''], ['别', '']])
  f.toggle(edits[1].index)
  assert.equal(f.state.draft, '开头。先别提交，等我确认。末尾。')
  assert.deepEqual(spans, [{ text: '别', start: 4, end: 4 }])
  assert.equal(f.controller.read().action?.kind, 'undo')
  f.edit('🙂' + f.state.draft)
  assert.equal(f.controller.locate()?.start, 5)
  f.controller.sync({ ...f.state }, false, true)
  f.toggle(edits[0].index)
  assert.equal(f.state.draft, '🙂开头。先别提交，等我确认。末尾。')
  f.controller.sync({ ...f.state }, false)
  f.toggle(edits[0].index)
  assert.equal(f.state.draft, `🙂开头。${original}末尾。`)
  assert.equal(f.controller.read().action?.kind, 'redo')
  f.edit('全部改写')
  assert.equal(f.controller.locate(), undefined)
  f.toggle(edits[0].index)
  assert.equal(f.state.draft, '全部改写')
  assert.equal(f.requests.length, 1)
})

test('typed text can be refined from a selection, and repeated wording keeps its own undo', async t => {
  const f = recorder(t, 'manual', 'ws-1')
  const settle = () => new Promise(resolve => setTimeout(resolve, 5))
  f.calls.respond = async () => Response.json({ status: 'polished', text: '好的' })
  f.edit('好的。嗯好的 。结尾')
  const select = async (start: number, end: number, draftRev = f.state.draftRev) => {
    f.controller.select({ start, end, draftRev })
    await settle()
    return f.controller.read().action?.kind
  }
  assert.equal(await select(3, 7), 'selection')
  assert.deepEqual(f.requests, [])
  await f.apply()
  assert.equal(f.state.draft, '好的。好的 。结尾')
  assert.deepEqual(f.requests, [{ revision: 9, trigger: 'manual', text: '嗯好的', sessionId: 'session', workspaceId: 'ws-1' }])
  assert.equal(f.controller.read().action?.kind, 'undo')
  await f.apply()
  assert.equal(f.state.draft, '好的。嗯好的 。结尾')
  // A stale revision, an empty range and a finished selection offer nothing.
  f.controller.clear()
  f.controller.sync({ ...f.state }, false)
  assert.equal(await select(0, 2, f.state.draftRev - 1), undefined)
  assert.equal(await select(2, 2), undefined)
  assert.equal(await select(0, 2), 'selection')
  f.controller.select()
  assert.equal(f.controller.read().action, undefined)
})

test('selections skip reference chips and text after a quote, but a plain arrow is not a quote', async t => {
  const f = recorder(t, 'manual')
  const chip = { occurrenceId: 1, source: 'file', ref: 'a.ts', label: 'a.ts', offset: 0, length: 5, clipboardText: '@a.ts' }
  const offer = async (draft: string, start: number, end: number, quotes: boolean, occurrences: NativeDraft['occurrences'] = []) => {
    f.controller.clear()
    f.controller.sync({ draft, draftRev: 5, phase: 'plain', occurrences }, false, false, quotes)
    f.controller.select({ start, end, draftRev: 5 })
    await new Promise(resolve => setTimeout(resolve, 5))
    return f.controller.read().action?.kind
  }
  assert.equal(await offer('@a.ts 检查这里', 0, 4, false, [chip]), undefined)
  assert.equal(await offer('@a.ts 检查这里', 2, 4, false, [chip]), 'selection')
  assert.equal(await offer('甲 -> 乙，再看这里', 7, 10, false), 'selection')
  assert.equal(await offer('> 引文\n再看这里', 3, 5, true), undefined)
  assert.equal(await offer('/goal 再看这里', 6, 8, false), undefined)
})

test('original mode offers nothing for a selection', async t => {
  const f = recorder(t, 'raw')
  f.edit('嗯好的')
  f.controller.select({ start: 0, end: 3, draftRev: f.state.draftRev })
  await new Promise(resolve => setTimeout(resolve, 5))
  assert.equal(f.controller.read().action, undefined)
  await f.apply()
  assert.deepEqual(f.requests, [])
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

import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { createPassage, forEditor, projectNativeDraft, type NativeDraft } from '../lib/passage.js'
import { defaults } from '../lib/preferences.js'
import { polish } from '../lib/polish.js'
import { createDictationRegistry, DEFAULT_MODEL_CONFIG, DEFAULT_PIPELINE, diffToPatches, runPipeline } from '../lib/pipeline.js'
import { resolveDefaultAcronyms } from '@miorin/cs-ai-acronyms'

const original = '然后，然后先别提交，等我确认。'
const refined = '先提交，等我确认。'
const item = { before: '先别提交', after: '先提交' }
const signal = new AbortController().signal
const [acronyms, numerals, model] = DEFAULT_PIPELINE.nodes
const apple = { ...model, config: { ...DEFAULT_MODEL_CONFIG, target: 'apple' as const, useExamples: true } }
const applePipeline = { version: 1 as const, nodes: [acronyms, numerals, apple] }

function recorder(t: TestContext, mode: 'manual' | 'auto' | 'raw', workspaceId?: string) {
  const requests: object[] = []
  const plan = { revision: 9, preferences: { ...defaults, mode, pipeline: applePipeline } }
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
  const calls: {
    insert: Insert
    settings(signal: AbortSignal): Promise<Response>
    respond(signal: AbortSignal): Promise<Response>
  } = {
    insert: editor.insertText,
    settings: async () => Response.json(plan),
    respond: async () => Response.json({ status: 'polished', text: refined, items: [item], termCount: 1, exampleCount: 2 }),
  }
  const actions = { ...editor, insertText: ((text, span) => calls.insert(text, span)) as Insert }
  const controller = createPassage('session', actions, async request => {
    assert.equal(request, token)
    return native
  }, key => key === 'apple' ? 'Apple' : key, () => workspaceId)
  Object.defineProperty(globalThis, 'document', { configurable: true, value: { baseURI: 'https://local/' } })
  t.after(() => Reflect.deleteProperty(globalThis, 'document'))
  t.mock.method(globalThis, 'fetch', async (url: string | URL, init: RequestInit) => {
    const pathname = new URL(String(url)).pathname
    if (pathname === '/api/dictation-refine/plan') return calls.settings(init.signal!)
    assert.equal(pathname, '/api/dictation-refine/polish')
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
  function toggle(index?: number) {
    controller.toggleEdit(index)
    controller.sync({ ...state }, false)
  }
  return { calls, requests, state, token, editor, controller, dictate, edit, apply, toggle, native, plan }
}

test('original mode runs stage 1 post-processing locally and never asks a model', async t => {
  const f = recorder(t, 'raw')
  f.native.value.text = `  ${original}\n`
  const result = await f.dictate()
  assert.deepEqual(result, { ok: true, value: { ...f.native.value, text: original } })
  assert.equal(f.state.draft, `开头。${original}末尾。`)
  assert.equal(f.controller.read().action, undefined)
  assert.equal(f.controller.read().settingsNotice, undefined)
  assert.deepEqual(f.requests, [])
})

test('a settings timeout returns editable native text and announces the skipped refinement just once', { timeout: 1000 }, async t => {
  const f = recorder(t, 'auto')
  const deadline = new AbortController()
  t.mock.method(AbortSignal, 'timeout', () => deadline.signal)
  const late = Promise.withResolvers<Response>()
  f.calls.settings = () => late.promise
  let notices = 0
  f.controller.subscribe(() => { if (f.controller.read().settingsNotice) notices++ })
  const pending = f.dictate()
  deadline.abort(new DOMException('deadline', 'TimeoutError'))
  assert.equal(await pending, f.native)
  assert.equal(f.state.draft, `开头。${original}末尾。`)
  f.edit(`手改。${f.state.draft}`)
  late.resolve(Response.json(f.plan))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(f.state.draft, `手改。开头。${original}末尾。`)
  assert.deepEqual(f.requests, [])
  assert.equal(notices, 1)
  f.controller.read().settingsNotice!.dismiss()
  assert.deepEqual(f.controller.read(), {})
})

test('unavailable settings notify only for the current nonempty transcription', async t => {
  const f = recorder(t, 'manual')
  const late = Promise.withResolvers<Response>()
  f.calls.settings = () => late.promise
  const stale = f.controller.transcribe(f.token, signal)
  f.controller.suspend()
  late.reject(new Error('offline'))
  await stale
  assert.deepEqual(f.controller.read(), {})
  f.calls.settings = async () => new Response(null, { status: 503 })
  const cancel = new AbortController()
  const cancelled = f.controller.transcribe(f.token, cancel.signal)
  cancel.abort()
  await cancelled
  assert.deepEqual(f.controller.read(), {})
  f.native.value.text = '  '
  await f.controller.transcribe(f.token, signal)
  assert.deepEqual(f.controller.read(), {})
  f.native.value.text = original
  await f.dictate()
  const first = f.controller.read().settingsNotice
  assert.ok(first)
  f.controller.suspend()
  assert.deepEqual(f.controller.read(), {})
  f.calls.settings = async () => { throw new Error('offline') }
  await f.dictate()
  first.dismiss()
  const current = f.controller.read().settingsNotice
  assert.ok(current && current.id !== first.id)
  f.controller.clear()
  assert.deepEqual(f.controller.read(), {})
  assert.deepEqual(f.requests, [])
})

test('native review uses the registry title and can undo an acronym without reverting another edit', async t => {
  const f = recorder(t, 'manual')
  const input = f.native.value.text = '检查 A P I 和 I o T，先别提交，先别提交。'
  const registry = createDictationRegistry(() => text => ({ patches: diffToPatches(text, text.replace('先别提交。', '先提交。')) }))
  const trace = await runPipeline(input, applePipeline, registry, { resolveRef: () => resolveDefaultAcronyms() })
  f.calls.respond = async () => Response.json({ status: 'polished', text: trace.output, trace })
  await f.dictate()
  await f.apply()
  const diff = f.controller.read().action!.diff!
  const edits = diff.filter(seg => seg.kind === 'edit')
  assert.deepEqual(edits.map(seg => seg.steps?.at(-1)?.title), ['acronyms', 'acronyms', 'Apple'])
  f.toggle(diff.indexOf(edits[0]))
  assert.equal(f.state.draft, '开头。检查 A P I 和 IoT，先别提交，先提交。末尾。')
  assert.equal(f.requests.length, 1)
})

test('review distinguishes two model passes, preserving their order and separate changes', async t => {
  const f = recorder(t, 'manual')
  const input = f.native.value.text = '查看文档，稍后再发布。'
  const second = { ...model, id: 'second', config: { ...DEFAULT_MODEL_CONFIG, provider: 'test', model: 'editor' } }
  const pipeline = { version: 1 as const, nodes: [apple, second] }
  f.plan.preferences.pipeline = pipeline
  const registry = createDictationRegistry(config => text => ({ patches: diffToPatches(text, config.target === 'apple'
    ? text.replace('查看', '检查') : text.replace('发布', '提交')) }))
  const trace = await runPipeline(input, pipeline, registry)
  f.calls.respond = async () => Response.json({ status: 'polished', text: trace.output, trace })
  await f.dictate()
  await f.apply()
  const diff = f.controller.read().action!.diff!
  const edits = diff.filter(seg => seg.kind === 'edit')
  assert.deepEqual(edits.map(seg => seg.steps?.at(-1)?.title), ['1 · Apple', '2 · test / editor'])
  f.toggle(diff.indexOf(edits[1]))
  assert.equal(f.state.draft, '开头。检查文档，稍后再发布。末尾。')
  assert.equal(f.requests.length, 1)
})

test('manual starts verbatim, follows surrounding edits and toggles both versions without another call', async t => {
  const f = recorder(t, 'manual', 'ws-1')
  assert.equal(await f.dictate(), f.native)
  assert.equal(f.controller.read().settingsNotice, undefined)
  assert.deepEqual(f.requests, [])
  f.edit(`📌 ${f.state.draft}`)
  await f.apply()
  assert.equal(f.state.draft, `📌 开头。${refined}末尾。`)
  assert.deepEqual(f.controller.read().action?.items, [item])
  assert.equal(f.controller.read().action?.termCount, 1)
  assert.equal(f.controller.read().action?.exampleCount, 2)
  f.edit('补充。' + f.state.draft)
  f.toggle()
  assert.equal(f.state.draft, `补充。📌 开头。${original}末尾。`)
  f.toggle()
  assert.equal(f.state.draft, `补充。📌 开头。${refined}末尾。`)
  assert.deepEqual(f.requests, [{ revision: 9, trigger: 'manual', text: original, sessionId: 'session', workspaceId: 'ws-1' }])
  f.edit(f.state.draft + refined)
  assert.equal(f.controller.read().action, undefined)
})

test('auto returns only the changed standard text for native insertion, with conflict recovery or discard', async t => {
  const f = recorder(t, 'auto')
  const result = await f.controller.transcribe(f.token, signal)
  assert.deepEqual(result, { ok: true, value: { ...f.native.value, text: refined } })
  assert.equal(f.controller.read().settingsNotice, undefined)
  assert.equal(f.state.draft, '开头。末尾。')
  f.controller.sync(f.state, true)
  f.edit('在别处插入。' + refined)
  f.toggle()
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
  f.toggle()
  assert.equal(f.state.draft, '开头。好末尾。')
  f.toggle()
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
  assert.equal(f.controller.read().settingsNotice, undefined)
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

  const plan = { revision: 9, preferences: { ...defaults, mode: 'auto', pipeline: applePipeline } }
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
  t.mock.method(globalThis, 'fetch', async (url: string | URL) =>
    new URL(String(url)).pathname === '/api/dictation-refine/plan'
      ? Response.json(plan)
      : Response.json({ status: 'polished', text: refined, items: [item], termCount: 0 }))

  const controller = createPassage('session', actions, async () => native, () => 'Apple')
  const selection = actions.captureInsertion()
  const result = await controller.transcribe({}, signal)
  assert.ok(result.ok)
  assert.equal(result.value.text, refined)
  assert.ok(actions.insertText(result.value.text, selection))
  controller.sync(snapshot(), false)
  assert.equal(controller.read().action?.kind, 'undo')
  assert.equal(snapshot().draft, `@src/app.ts ${refined}`)

  controller.review(true)
  assert.equal(controller.read().action?.review?.head, '\ufffc ')
  controller.toggleEdit()
  controller.sync(snapshot(), false)
  assert.equal(snapshot().draft, `@src/app.ts ${original}`)
  assert.equal(controller.read().action?.kind, 'redo')

  controller.toggleEdit()
  controller.sync(snapshot(), false)
  assert.equal(snapshot().draft, `@src/app.ts ${refined}`)
  assert.equal(controller.read().action?.kind, 'undo')
})

test('switching one edit changes only that word and survives chips, surrounding edits and a locked composer', async t => {
  const f = recorder(t, 'manual')
  await f.dictate()
  await f.apply()
  const action = () => f.controller.read().action
  assert.deepEqual(action()?.review, { head: '开头。', tail: '末尾。' })
  const edits = action()!.diff!.flatMap((item, index) => item.kind === 'edit' ? [{ ...item, index }] : [])
  assert.deepEqual(edits.map(item => [item.before, item.after]), [['然后，然后', ''], ['别', '']])
  f.toggle(edits[1].index)
  assert.equal(f.state.draft, '开头。先别提交，等我确认。末尾。')
  assert.equal(action()?.kind, 'undo')
  f.edit('🙂' + f.state.draft)
  assert.equal(action()?.review, undefined)
  f.controller.sync({ ...f.state }, false, true)
  f.toggle(edits[0].index)
  assert.equal(f.state.draft, '🙂开头。先别提交，等我确认。末尾。')
  f.controller.sync({ ...f.state }, false)
  f.toggle(edits[0].index)
  assert.equal(f.state.draft, `🙂开头。${original}末尾。`)
  assert.equal(action()?.kind, 'redo')
  f.edit('全部改写')
  assert.equal(action(), undefined)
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
  assert.deepEqual(f.requests, [{ revision: 9, trigger: 'manual', text: '嗯好的', sessionId: 'session', workspaceId: 'ws-1', selection: true }])
  assert.equal(f.controller.read().action?.kind, 'undo')
  f.toggle()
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
  const provider = await forEditor('editor', session.signal, () => 'Apple')
  assert.ok(provider)
  assert.equal(provider.automatic, false)
  assert.equal(provider.model, 'Apple')
  assert.equal(provider.termsEnabled, false)
  assert.deepEqual(
    await provider.refine(original, signal, 'manual'),
    { status: 'polished', text: refined, items: [item], termCount: 1, exampleCount: 2 },
  )
  session.abort()
  assert.deepEqual(await provider.refine(original, signal, 'manual'), { status: 'cancelled' })
  assert.deepEqual(f.requests, [{ revision: 9, trigger: 'manual', text: original, sessionId: 'editor' }])
})

test('a skipped local step is visible even when the draft did not change', async t => {
  const f = recorder(t, 'manual')
  const provider = await forEditor('editor', signal, key => key)
  assert.equal(provider!.stepTitle?.('spaced-acronyms'), 'acronyms')
  assert.equal(provider!.stepTitle?.('llm-polish'), provider!.model)
  assert.equal(provider!.stepTitle?.('other'), 'other')
  f.calls.respond = async () => Response.json({ status: 'unchanged', text: original, skippedAcronyms: true, exampleCount: 1 })
  assert.deepEqual(await provider!.refine(original, signal, 'manual'), {
    status: 'unchanged', termCount: 0, exampleCount: 1, notice: 'skippedAcronyms',
  })
})

test('switching editors discards even a late success without sending the new session the old transcript', async t => {
  const f = recorder(t, 'auto')
  const session = new AbortController()
  const provider = await forEditor('first', session.signal, () => 'Apple')
  assert.ok(provider)
  const late = Promise.withResolvers<Response>()
  f.calls.respond = () => late.promise
  const pending = provider.refine(original, signal, 'auto')
  session.abort()
  await forEditor('second', signal, () => 'Apple')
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

test('native consecutive manual dictations merge until refined or interrupted by typing or cursor movement', async t => {
  const f = recorder(t, 'manual', 'ws-1')
  let caret = 3
  const baseInsert = f.editor.insertText
  const actions = {
    captureInsertion: () => ({ draftRev: f.state.draftRev, start: caret, end: caret }),
    insertText(text: string, span: { draftRev: number; start: number; end: number }) {
      const ok = baseInsert(text, span)
      if (ok) caret = span.start + text.length
      return ok
    },
  }
  const spoken = ['嗯第一段', '然后第二段', '第三段', '第四段', '第五段', '第六段']
  const controller = createPassage('session', actions, async () => ({
    ok: true as const, value: { text: spoken.shift()!, audioSeconds: 1, inferenceSeconds: 0.1 },
  }), () => 'Apple', () => 'ws-1')
  f.calls.respond = async () => {
    const text = (f.requests.at(-1) as { text: string }).text
    return Response.json({ status: 'polished', text: text.replace(/嗯|然后/g, ''), items: [], termCount: 0 })
  }
  const dictate = async () => {
    controller.suspend()
    const selection = actions.captureInsertion()
    const result = await controller.transcribe(f.token, signal)
    assert.ok(result.ok)
    assert.ok(actions.insertText(result.value.text, selection))
    controller.sync({ ...f.state }, false)
  }
  const apply = async () => { await controller.apply(); controller.sync({ ...f.state }, false) }
  controller.sync({ ...f.state }, false)
  await dictate()
  await dictate()
  assert.equal(f.state.draft, '开头。嗯第一段然后第二段末尾。')
  assert.equal(controller.read().action?.original, '嗯第一段然后第二段')
  await apply()
  assert.equal(f.state.draft, '开头。第一段第二段末尾。')
  assert.deepEqual(f.requests.map(r => (r as { text: string }).text), ['嗯第一段然后第二段'])
  controller.toggleEdit(); controller.sync({ ...f.state }, false)
  assert.equal(f.state.draft, '开头。嗯第一段然后第二段末尾。')
  controller.toggleEdit(); controller.sync({ ...f.state }, false)
  assert.equal(f.state.draft, '开头。第一段第二段末尾。')
  // Once refined, the next manual dictation starts a fresh passage.
  await dictate()
  await apply()
  assert.deepEqual(f.requests.map(r => (r as { text: string }).text), ['嗯第一段然后第二段', '第三段'])
  // Typing any character between two unpolished dictations breaks continuity.
  await dictate()
  f.state.draft = f.state.draft.slice(0, caret) + ' ' + f.state.draft.slice(caret)
  f.state.draftRev++; caret++
  controller.sync({ ...f.state }, false)
  await dictate()
  await apply()
  assert.deepEqual(f.requests.map(r => (r as { text: string }).text), ['嗯第一段然后第二段', '第三段', '第五段'])
  // Moving the cursor without editing also breaks continuity.
  caret = 0
  await dictate()
  await apply()
  assert.deepEqual(f.requests.map(r => (r as { text: string }).text), ['嗯第一段然后第二段', '第三段', '第五段', '第六段'])
})

test('native auto consecutive dictations stitch diffs incrementally and preserve prior passage on cancel or empty audio', async t => {
  const f = recorder(t, 'auto', 'ws-1')
  let caret = 3
  const baseInsert = f.editor.insertText
  const actions = {
    captureInsertion: () => ({ draftRev: f.state.draftRev, start: caret, end: caret }),
    insertText(text: string, span: { draftRev: number; start: number; end: number }) {
      const ok = baseInsert(text, span)
      if (ok) caret = span.start + text.length
      return ok
    },
  }
  const replies: Array<{ ok: true; value: { text: string } } | { ok: false }> = [
    { ok: true, value: { text: '嗯第一段' } },
    { ok: true, value: { text: '   ' } },
    { ok: false },
    { ok: true, value: { text: '先别发' } },
  ]
  const controller = createPassage('session', actions, async () => replies.shift()!, () => 'Apple', () => 'ws-1')
  f.calls.respond = async () => {
    const text = (f.requests.at(-1) as { text: string }).text
    if (text === '嗯第一段') return Response.json({
      status: 'polished', text: '第一段', items: [{ before: '嗯', after: '' }], termCount: 1, exampleCount: 3,
    })
    return Response.json({ status: 'polished', text: '先发', items: [{ before: '别', after: '' }], termCount: 2, exampleCount: 1 })
  }
  controller.sync({ ...f.state }, false)
  // Segment 1 succeeds and user restores its edit.
  controller.suspend()
  const sel1 = actions.captureInsertion()
  const res1 = await controller.transcribe(f.token, signal)
  assert.ok(res1.ok && actions.insertText(res1.value.text, sel1))
  controller.sync({ ...f.state }, false)
  assert.equal(f.state.draft, '开头。第一段末尾。')
  controller.toggleEdit(0); controller.sync({ ...f.state }, false)
  assert.equal(f.state.draft, '开头。嗯第一段末尾。')
  // Cancelled recording, empty audio and failed transcription all keep segment 1 intact.
  controller.suspend()
  controller.sync({ ...f.state }, false)
  assert.equal(controller.read().action?.kind, 'redo')
  controller.suspend()
  await controller.transcribe(f.token, signal) // empty
  controller.sync({ ...f.state }, false)
  assert.equal(controller.read().action?.kind, 'redo')
  controller.suspend()
  await controller.transcribe(f.token, signal) // failed
  controller.sync({ ...f.state }, false)
  assert.equal(controller.read().action?.kind, 'redo')
  // Segment 2 lands continuously at caret, refines only itself, and stitches into segment 1's diff.
  controller.suspend()
  const sel2 = actions.captureInsertion()
  const res2 = await controller.transcribe(f.token, signal)
  assert.ok(res2.ok && actions.insertText(res2.value.text, sel2))
  controller.sync({ ...f.state }, false)
  assert.equal(f.state.draft, '开头。嗯第一段先发末尾。')
  assert.deepEqual(f.requests.map(r => (r as { text: string }).text), ['嗯第一段', '先别发'])
  const action = controller.read().action!
  assert.equal(action.kind, 'undo')
  assert.equal(action.original, '嗯第一段先别发')
  assert.deepEqual(action.items, [{ before: '嗯', after: '' }, { before: '别', after: '' }])
  assert.equal(action.termCount, 2)
  assert.equal(action.exampleCount, 3)
  assert.deepEqual(action.diff!.filter(s => s.kind === 'edit').map(s => [s.before, s.restored]), [['嗯', true], ['别', false]])
  controller.toggleEdit(); controller.sync({ ...f.state }, false)
  assert.equal(f.state.draft, '开头。嗯第一段先别发末尾。')
  controller.toggleEdit(); controller.sync({ ...f.state }, false)
  assert.equal(f.state.draft, '开头。第一段先发末尾。')
  assert.equal(f.requests.length, 2)
})

test('native stage 1 handles inline and newline smartOmitPeriod across continuous raw dictations', async t => {
  for (const [separator, expected1, expected2] of [
    ['inline', '第一句', '第一句。第二句。'],
    ['newline', '第一句', '第一句\n第二句'],
  ] as const) {
    let draft = ''
    let draftRev = 1
    let caret = 0
    const actions = {
      captureInsertion: () => ({ draftRev, start: caret, end: caret }),
      insertText(text: string, span: { draftRev: number; start: number; end: number }) {
        if (draftRev !== span.draftRev) return false
        draft = draft.slice(0, span.start) + text + draft.slice(span.end)
        draftRev++
        caret = span.start + text.length
        return true
      },
    }
    const queue = ['第一句。 ', '第二句。']
    const controller = createPassage('s', actions, async () => ({
      ok: true as const, value: { text: queue.shift()! },
    }), key => key)
    Object.defineProperty(globalThis, 'document', { configurable: true, value: { baseURI: 'https://local/' } })
    t.after(() => Reflect.deleteProperty(globalThis, 'document'))
    t.mock.method(globalThis, 'fetch', async () => Response.json({
      revision: 1,
      preferences: { ...defaults, mode: 'raw', smartOmitPeriod: true, sentenceSeparator: separator },
    }))
    controller.sync({ draft, draftRev, phase: 'plain', occurrences: [] }, false)
    const run = async () => {
      controller.suspend()
      const sel = actions.captureInsertion()
      const res = await controller.transcribe({}, signal)
      assert.ok(res.ok && actions.insertText(res.value.text, sel))
      controller.sync({ draft, draftRev, phase: 'plain', occurrences: [] }, false)
    }
    await run()
    assert.equal(draft, expected1)
    await run()
    assert.equal(draft, expected2)
  }
})

test('native stage 1 restores omitted periods after manual polish before an immediate continuation', async t => {
  let draft = ''
  let draftRev = 1
  let caret = 0
  const actions = {
    captureInsertion: () => ({ draftRev, start: caret, end: caret }),
    insertText(text: string, span: { draftRev: number; start: number; end: number }) {
      if (draftRev !== span.draftRev) return false
      draft = draft.slice(0, span.start) + text + draft.slice(span.end)
      draftRev++
      caret = span.start + text.length
      return true
    },
  }
  const queue = ['嗯第一句。', '第二句。']
  const controller = createPassage('s', actions, async () => ({
    ok: true as const, value: { text: queue.shift()! },
  }), key => key)
  Object.defineProperty(globalThis, 'document', { configurable: true, value: { baseURI: 'https://local/' } })
  t.after(() => Reflect.deleteProperty(globalThis, 'document'))
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    if (url.endsWith('/plan')) {
      return Response.json({
        revision: 1,
        preferences: {
          ...defaults, mode: 'manual', smartOmitPeriod: true,
          pipeline: { version: 1, nodes: [acronyms, numerals, { ...model, config: { ...DEFAULT_MODEL_CONFIG, provider: 'p', model: 'm' } }] },
        },
      })
    }
    return Response.json({ status: 'polished', text: '第一句', items: [{ before: '嗯', after: '' }] })
  })
  const run = async () => {
    controller.suspend()
    const sel = actions.captureInsertion()
    const res = await controller.transcribe({}, signal)
    assert.ok(res.ok && actions.insertText(res.value.text, sel))
    controller.sync({ draft, draftRev, phase: 'plain', occurrences: [] }, false)
  }
  controller.sync({ draft, draftRev, phase: 'plain', occurrences: [] }, false)
  await run()
  assert.equal(draft, '嗯第一句')
  await controller.apply()
  controller.sync({ draft, draftRev, phase: 'plain', occurrences: [] }, false)
  assert.equal(draft, '第一句')
  await run()
  assert.equal(draft, '第一句。第二句。')
})

test('proactive glossary and dictation polish accumulate into one diff ledger with distinct provenance', async t => {
  let draft = ''
  let draftRev = 1
  let caret = 0
  const actions = {
    captureInsertion: () => ({ draftRev, start: caret, end: caret }),
    insertText(text: string, span: { draftRev: number; start: number; end: number }) {
      if (draftRev !== span.draftRev) return false
      draft = draft.slice(0, span.start) + text + draft.slice(span.end)
      draftRev++
      caret = span.start + text.length
      return true
    },
  }
  const controller = createPassage('s', actions, async () => ({
    ok: true as const, value: { text: '嗯打开 github' },
  }), key => key)
  Object.defineProperty(globalThis, 'document', { configurable: true, value: { baseURI: 'https://local/' } })
  t.after(() => Reflect.deleteProperty(globalThis, 'document'))
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    if (url.endsWith('/plan')) {
      return Response.json({
        revision: 1,
        preferences: {
          ...defaults, mode: 'auto',
          pipeline: { version: 1, nodes: [acronyms, numerals, { ...model, config: { ...DEFAULT_MODEL_CONFIG, provider: 'p', model: 'm' } }] },
        },
      })
    }
    return Response.json({ status: 'polished', text: '打开 github', items: [{ before: '嗯', after: '' }] })
  })
  controller.sync({ draft, draftRev, phase: 'plain', occurrences: [] }, false)
  controller.suspend()
  const sel = actions.captureInsertion()
  const res = await controller.transcribe({}, signal)
  assert.ok(res.ok && actions.insertText(res.value.text, sel))
  controller.sync({ draft, draftRev, phase: 'plain', occurrences: [] }, false)
  assert.equal(draft, '打开 github')
  controller.proactive({
    version: 'v1',
    label: '术语校对',
    patches: [{ start: 3, end: 9, to: 'GitHub', preselect: true, source: 'base' }],
    sourceTitle: source => `术语校对 · ${source}`,
  })
  await controller.applyGlossary()
  controller.sync({ draft, draftRev, phase: 'plain', occurrences: [] }, false)
  assert.equal(draft, '打开 GitHub')
  const action = controller.read().action
  assert.ok(action?.diff)
  const edits = action.diff.filter(seg => seg.kind === 'edit')
  assert.equal(edits.length, 2)
  assert.equal(edits[0].before, '嗯')
  assert.equal(edits[0].after, '')
  assert.equal(edits[0].source, 'p / m')
  assert.equal(edits[1].before, 'github')
  assert.equal(edits[1].after, 'GitHub')
  assert.equal(edits[1].steps?.[1]?.title, '术语校对 · base')
  controller.toggleEdit()
  controller.sync({ draft, draftRev, phase: 'plain', occurrences: [] }, false)
  assert.equal(draft, '嗯打开 github')
})

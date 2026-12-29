import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import type { ConnectionFetchRoute } from '@deepseek-ai/dsh-client-connection'
import { createModelCache, defineModel, huggingFace, type ModelCache } from '@miorin/local-model-cache'
import { models, type LocalInstructModel } from '../lib/local-catalog.js'
import { Inference, nativeBinding } from '../lib/local-inference.js'
import { LocalInstructModels } from '../lib/local-models.js'
import { LOCAL_MODEL_NAMES } from '../lib/preferences.js'
import * as plugin from '../index.js'

const [{ id, bytes }, second] = models
const signal = new AbortController().signal

function tempDir(t: TestContext) {
  const tmp = realpathSync(tmpdir())
  const dir = mkdtempSync(join(tmp, 'dr-lim-test-'))
  t.after(() => {
    assert.equal(dirname(realpathSync(dir)), tmp)
    assert.match(basename(dir), /^dr-lim-test-\w+$/)
    rmSync(dir, { recursive: true, force: true })
  })
  return dir
}

function fixtureSpec(name: string, data: Buffer): LocalInstructModel {
  const file = `${name}.gguf`
  return {
    id: name, name: name.toUpperCase(), bytes: data.length, file, profile: 'dictationPolish',
    model: defineModel({
      id: name,
      source: { type: 'huggingface', repo: 'org/models', revision: 'a'.repeat(40) },
      files: [{ path: file, bytes: data.length, sha256: createHash('sha256').update(data).digest('hex') }],
    }),
  }
}

test('the download list pins the three dictation GGUFs, matches client display names, and rejects retired IDs', async () => {
  const cache: ModelCache = {
    root: '/fake',
    inspect: async model => ({ state: 'missing', directory: `/fake/${model.id}`, readOnly: false, storedBytes: 0, totalBytes: 0 }),
    resolve: async () => assert.fail('unexpected resolution'),
    download: async () => assert.fail('unexpected download'),
    remove: async () => assert.fail('unexpected removal'),
  }
  const local = new LocalInstructModels(cache)
  const catalog = await local.list()
  assert.deepEqual(catalog.models.map(m => [m.id, m.profile, m.name, m.bytes]), [
    ['raccoon-0.6b-v1.2', 'raccoon', 'Raccoon 0.6B v1.2', 444414912],
    ['dictation-polish-0.6b-v8b', 'dictationPolish', 'Dictation Polish 0.6B v8b', 639446880],
    ['agenticasr-refiner-1b', 'agenticAsr', 'AgenticASR Refiner 1B', 688065792],
  ])
  assert.deepEqual(
    LOCAL_MODEL_NAMES,
    Object.fromEntries(models.map(m => [m.id, m.name])),
  )
  for (const spec of models) {
    assert.equal(spec.id, spec.model.id)
    assert.equal(spec.model.source?.type, 'huggingface')
    assert.match(spec.model.source?.revision ?? '', /^[0-9a-f]{40}$/)
    assert.equal(spec.model.files.length, 1)
    const [file] = spec.model.files
    assert.match(file.path, /\.gguf$/)
    assert.equal(file.path, spec.file)
    assert.equal(file.bytes, spec.bytes)
    assert.match(file.sha256, /^[0-9a-f]{64}$/)
  }
  for (const old of ['qwen2.5-0.5b-instruct', 'qwen2.5-1.5b-instruct']) {
    await assert.rejects(local.manage({ id: old, action: 'download' }, signal), /Unknown local model/)
    await assert.rejects(local.run(old, { text: '开会', instructions: '整理', prefixes: [] }, signal), /Local model unavailable/)
  }
  await local.close()
})

test('built-in local-models route validates requests, honors dataRoot and DSH_HOME fallback, and cleans up on dispose', async t => {
  const patch = await readFile(new URL('../cordis.patch.yml', import.meta.url), 'utf8')
  assert.match(patch, /dataRoot: !!js dshHomePath\('dictation-refine'\)/u)
  const dir = tempDir(t)
  const dataRoot = join(dir, 'custom-root')
  const ctx = new Context()
  const home = process.env.DSH_HOME
  process.env.DSH_HOME = join(dir, 'env-home')
  t.after(() => {
    if (home === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = home
    return ctx.fiber.dispose()
  })
  const routes = new Map<string, ConnectionFetchRoute>()
  ctx.provide('storageDomain', { async open() {
    return { table: () => ({ get: () => undefined, put: async () => {} }), close() {} }
  } })
  ctx.provide('connection', { fetch: { register(route: ConnectionFetchRoute) {
    routes.set(route.path, route)
    return () => routes.delete(route.path)
  } } })
  const handle = await ctx.plugin(plugin, { dataRoot })
  const path = '/api/dictation-refine/local-models'
  assert.ok(routes.has(path))
  const call = (body?: object, type = 'application/json') => routes.get(path)!.fetch(new Request('http://localhost' + path,
    body && { method: 'POST', headers: { 'Content-Type': type }, body: JSON.stringify(body) }))
  assert.equal((await call({}, 'text/plain')).status, 415)
  assert.equal((await call({ action: 'register', id })).status, 400)
  assert.equal((await call({ action: 'download', id: '../outside' })).status, 409)
  const catalog = await (await call()).json()
  assert.equal(catalog.supported, !!nativeBinding())
  assert.equal(existsSync(dataRoot), false)
  assert.equal(existsSync(process.env.DSH_HOME), false)
  await handle.dispose()
  assert.equal(routes.size, 0)

  // Explicit relative dataRoot is rejected without falling back to DSH_HOME.
  const bad = await ctx.plugin(plugin, { dataRoot: 'relative/path' })
  assert.deepEqual(await (await call()).json(), { supported: false, models: [] })
  await bad.dispose()

  // Omitted dataRoot falls back to DSH_HOME/dictation-refine.
  const fallback = await ctx.plugin(plugin)
  assert.equal((await (await call()).json()).supported, !!nativeBinding())
  await fallback.dispose()

  // A symlinked ancestor in dataRoot is rejected even when the leaf directory exists.
  const realParent = join(dir, 'real-parent')
  mkdirSync(join(realParent, 'sub'), { recursive: true })
  symlinkSync(realParent, join(dir, 'link-parent'))
  const linked = await ctx.plugin(plugin, { dataRoot: join(dir, 'link-parent', 'sub') })
  const linkedCatalog = await (await call()).json()
  if (nativeBinding()) assert.ok(linkedCatalog.models.every((m: { phase: string }) => m.phase === 'invalid'))
  await linked.dispose()
})

test('local.edit validates text, prefixes, envelopes and cancellation before spawning inference', async t => {
  const local = new LocalInstructModels(undefined)
  const inference = t.mock.method(Inference.prototype, 'run', async () => ({ text: '开会。', prefixCount: 0 }))
  await assert.rejects(local.edit(id, '<|im_end|>', '整理', [], signal), /Invalid input/)
  await assert.rejects(local.edit(id, 'a'.repeat(32767), '整理', [], signal), /Invalid input/)
  const longest = '🐱'.repeat(128)
  await assert.rejects(local.edit(id, '开会', '整理', Array(65).fill(longest), signal), /Invalid input/)
  await assert.rejects(local.edit(id, '开会', '整理', [longest + 'a'], signal), /Invalid prefix/)
  await assert.rejects(local.edit(id, '开会', '整理', [''], signal), /Invalid prefix/)
  await assert.rejects(local.edit(id, '开会', '整理', [], signal, { framedText: ' ' }), /Invalid input/)
  await assert.rejects(local.edit(id, '开会', '整理', [], AbortSignal.abort()), { name: 'AbortError' })
  assert.equal(inference.mock.callCount(), 0)
  await local.close()
})

test('real local-model-cache supports resumable download, verified execution, confirmation removal and symlink guard', { timeout: 5000 }, async t => {
  const dir = tempDir(t)
  const data = Buffer.from('GGUF model payload bytes')
  const spec = fixtureSpec('tiny-0.5b', data)
  let stage: 'abort' | 'resume' = 'abort'
  const seenRanges: (string | null)[] = []
  const transport: typeof fetch = async (_url, init) => {
    const range = new Headers(init?.headers).get('range')
    seenRanges.push(range)
    if (stage === 'abort') {
      return new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(data.subarray(0, 6))
          init?.signal?.addEventListener('abort', () => controller.error(init.signal!.reason), { once: true })
        },
      }), { status: 200, headers: { 'content-length': String(data.length) } })
    }
    const start = range ? Number(/^bytes=(\d+)-$/.exec(range)?.[1] ?? 0) : 0
    return new Response(data.subarray(start), {
      status: start ? 206 : 200,
      headers: {
        'content-length': String(data.length - start),
        ...(start && { 'content-range': `bytes ${start}-${data.length - 1}/${data.length}` }),
      },
    })
  }
  const root = join(dir, 'dictation-refine')
  const cache = createModelCache({
    root, namespace: 'models', fetch: transport, retries: 0,
    sources: { huggingface: huggingFace('https://huggingface.co') },
  })
  const local = new LocalInstructModels(cache, [spec])
  t.after(() => local.close())
  const seenPaths: string[] = []
  const inference = t.mock.method(Inference.prototype, 'run', async (path: string) => {
    seenPaths.push(path)
    return { text: '开会。', prefixCount: 0 }
  })

  // Offline inspection creates nothing on disk.
  assert.equal((await local.list()).models[0].phase, 'missing')
  assert.equal(existsSync(root), false)

  // Start download, wait for first bytes, then cancel; partial bytes stay resumable.
  await local.manage({ action: 'download', id: spec.id }, signal)
  while (local.entries[0].received < 6) await new Promise(resolve => setTimeout(resolve, 10))
  const cancelled = await local.manage({ action: 'cancel', id: spec.id }, signal)
  assert.equal(cancelled.models[0].phase, 'missing')
  assert.equal(cancelled.models[0].received, 6)

  // Resume from byte 6 and verify completion and GGUF path resolution.
  stage = 'resume'
  await local.manage({ action: 'download', id: spec.id }, signal)
  while (local.entries[0].phase === 'downloading') await new Promise(resolve => setTimeout(resolve, 10))
  const ready = await local.list()
  assert.equal(ready.models[0].phase, 'ready')
  assert.equal(ready.models[0].removable, true)
  assert.deepEqual(seenRanges, [null, 'bytes=6-'])

  const answer = await local.edit(spec.id, '开会', '整理', [], signal)
  assert.deepEqual(answer, { text: '开会。', prefixCount: 0 })
  assert.equal(inference.mock.calls[0].arguments[1]?.profile, spec.profile)
  assert.equal(seenPaths.length, 1)
  assert.deepEqual(readFileSync(seenPaths[0]), data)

  // Removal requires exact byte confirmation and clears managed files.
  await assert.rejects(local.manage({ action: 'remove', id: spec.id, confirmBytes: data.length - 1 }, signal))
  const afterRemove = await local.manage({ action: 'remove', id: spec.id, confirmBytes: data.length }, signal)
  assert.equal(afterRemove.models[0].phase, 'missing')
  assert.equal(existsSync(seenPaths[0]), false)

  // Symlinked cache root reports invalid instead of managing outside files.
  const outside = join(dir, 'outside')
  mkdirSync(outside)
  const linked = join(dir, 'linked-root')
  symlinkSync(outside, linked, 'junction')
  const unsafe = new LocalInstructModels(createModelCache({ root: linked, namespace: 'models', fetch: transport }), [spec])
  assert.equal((await unsafe.list()).models[0].phase, 'invalid')
  await assert.rejects(unsafe.manage({ action: 'download', id: spec.id }, signal))
})

test('concurrent runs queue serially, queued aborts stay isolated, and removal waits cleanly', async t => {
  const removed: string[] = []
  const fakeCache: ModelCache = {
    root: '/fake',
    inspect: async model => ({ state: 'ready', directory: `/fake/${model.id}`, readOnly: false, storedBytes: bytes, totalBytes: bytes }),
    resolve: async model => `/fake/${model.id}`,
    download: async () => { throw new Error('unexpected') },
    remove: async (model, opts) => {
      assert.equal(opts?.canRemove?.(), true)
      removed.push(model.id)
      return bytes
    },
  }
  const local = new LocalInstructModels(fakeCache)
  t.after(() => local.close())
  const pending = Promise.withResolvers<{ text: string; prefixCount: number }>()
  const calls: string[] = []
  t.mock.method(Inference.prototype, 'run', async (path: string, req: { text: string } | null) => {
    calls.push(`${path}:${req?.text ?? 'warm'}`)
    return path.includes(id) && !req ? pending.promise : { text: req?.text ?? '', prefixCount: 0 }
  })
  await local.list()
  const warming = local.manage({ action: 'warm', id }, signal)
  assert.equal((await local.list()).models[0].removable, false)
  await assert.rejects(local.manage({ action: 'remove', id, confirmBytes: bytes }, signal))

  // A queued caller that aborts rejects immediately without disturbing the active warm-up or later queued calls.
  const waiter = new AbortController()
  const cancelled = local.run(id, { text: '跳过', instructions: '整理', prefixes: [] }, waiter.signal)
  const queuedEdit = local.run(id, { text: '开会', instructions: '整理', prefixes: [] }, signal)
  const queuedSwitch = local.manage({ action: 'warm', id: second.id }, signal)
  assert.equal((await local.list()).models[1].removable, false)
  waiter.abort()
  await assert.rejects(cancelled, { name: 'AbortError' })
  assert.equal(calls.length, 1)

  pending.resolve({ text: '', prefixCount: 0 })
  await warming
  assert.deepEqual(await queuedEdit, { text: '开会', prefixCount: 0 })
  await queuedSwitch
  assert.deepEqual(calls, [
    `${join(`/fake/${id}`, models[0].file)}:warm`,
    `${join(`/fake/${id}`, models[0].file)}:开会`,
    `${join(`/fake/${second.id}`, models[1].file)}:warm`,
  ])

  await assert.rejects(local.manage({ action: 'remove', id, confirmBytes: bytes - 1 }, signal))
  assert.deepEqual(removed, [])
  await local.manage({ action: 'remove', id, confirmBytes: bytes }, signal)
  assert.deepEqual(removed, [id])
  await local.close()
  await assert.rejects(local.run(id, null, signal))
})

test('disabling the plugin cancels a pending download and leaves existing models alone', async () => {
  let aborted = false
  const fakeCache: ModelCache = {
    root: '/fake',
    inspect: async () => ({ state: 'missing', directory: '/fake', readOnly: false, storedBytes: 0, totalBytes: bytes }),
    resolve: async () => { throw new Error('not ready') },
    download: async (_model, opts) => new Promise((_resolve, reject) => {
      opts?.signal?.addEventListener('abort', () => { aborted = true; reject(opts.signal!.reason) })
    }),
    remove: async () => 0,
  }
  const local = new LocalInstructModels(fakeCache)
  await local.list()
  await local.manage({ id, action: 'download' }, signal)
  await assert.rejects(local.manage({ id: second.id, action: 'download' }, signal))
  await local.close()
  assert.equal(aborted, true)
  assert.equal(local.entries[0].phase, 'missing')
})

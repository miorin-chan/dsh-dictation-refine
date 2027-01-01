import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import type { ConnectionFetchRoute } from '@deepseek-ai/dsh-client-connection'
import {
  createModelCache,
  defineModel,
  huggingFace,
  type ManagedPythonRuntime,
  type ModelCache,
  type PythonRuntimeStatus,
} from '@miorin/local-model-cache'
import { allLocalModels, ggufModels, mlxModels, models, type LocalInstructModel } from '../lib/local-catalog.js'
import { Inference, nativeBinding, resolveLlamaTarget } from '../lib/local-inference.js'
import { LocalInstructModels } from '../lib/local-models.js'
import { LOCAL_MODEL_NAMES } from '../lib/pipeline.js'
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
    id: name, name: name.toUpperCase(), engine: 'gguf', bytes: data.length, file, profile: 'dictationPolish',
    model: defineModel({
      id: name,
      source: { type: 'huggingface', repo: 'org/models', revision: 'a'.repeat(40) },
      files: [{ path: file, bytes: data.length, sha256: createHash('sha256').update(data).digest('hex') }],
    }),
  }
}

function fakePythonRuntime(initial: PythonRuntimeStatus = 'required'): ManagedPythonRuntime & { installs: number } {
  let status = initial
  return {
    target: undefined,
    runtimeDirectory: '/fake/mlx-runtime',
    pythonPath: '/fake/mlx-runtime/venv/bin/python',
    managed: true,
    installs: 0,
    get status() { return status },
    async check() {
      if (status === 'ready') return true
      status = 'required'
      return false
    },
    async install() {
      this.installs += 1
      status = 'ready'
    },
    reset() { status = 'unchecked' },
  }
}

test('resolveLlamaTarget picks Metal on Apple Silicon, prefers Vulkan on Linux/Windows, and falls back to CPU', () => {
  const available = (specs: readonly string[]) => (spec: string) => {
    if (specs.includes(spec)) return `/pkg/${spec}/index.node`
    throw new Error('missing')
  }

  assert.deepEqual(
    resolveLlamaTarget({ platform: 'darwin', arch: 'arm64' }, { resolve: available(['@fugood/node-llama-darwin-arm64']) }),
    { binding: '/pkg/@fugood/node-llama-darwin-arm64/index.node', accelerator: 'metal', cpuOnly: false },
  )
  assert.deepEqual(
    resolveLlamaTarget({ platform: 'darwin', arch: 'arm64' }, { cpuOnly: true, resolve: available(['@fugood/node-llama-darwin-arm64']) }),
    { binding: '/pkg/@fugood/node-llama-darwin-arm64/index.node', accelerator: 'cpu', cpuOnly: true },
  )
  assert.deepEqual(
    resolveLlamaTarget({ platform: 'darwin', arch: 'x64' }, { resolve: available(['@fugood/node-llama-darwin-x64']) }),
    { binding: '/pkg/@fugood/node-llama-darwin-x64/index.node', accelerator: 'cpu', cpuOnly: true },
  )
  for (const [platform, arch] of [['linux', 'x64'], ['linux', 'arm64'], ['win32', 'x64'], ['win32', 'arm64']] as const) {
    const base = `@fugood/node-llama-${platform}-${arch}`
    const vulkan = `${base}-vulkan`
    assert.deepEqual(
      resolveLlamaTarget({ platform, arch }, { resolve: available([base, vulkan]) }),
      { binding: `/pkg/${vulkan}/index.node`, cpuBinding: `/pkg/${base}/index.node`, accelerator: 'vulkan', cpuOnly: false },
    )
    assert.deepEqual(
      resolveLlamaTarget({ platform, arch }, { resolve: available([base]) }),
      { binding: `/pkg/${base}/index.node`, accelerator: 'cpu', cpuOnly: true },
    )
  }
  assert.equal(resolveLlamaTarget({ platform: 'freebsd', arch: 'x64' }, { resolve: available([]) }), undefined)
})

test('the dual-engine download list pins GGUFs plus AgenticASR MLX, matches display names, and rejects retired IDs', async () => {
  const cache: ModelCache = {
    root: '/fake',
    inspect: async model => ({ state: 'missing', directory: `/fake/${model.id}`, readOnly: false, storedBytes: 0, totalBytes: 0 }),
    resolve: async () => assert.fail('unexpected resolution'),
    download: async () => assert.fail('unexpected download'),
    remove: async () => assert.fail('unexpected removal'),
  }
  const local = new LocalInstructModels(cache)
  const catalog = await local.list()
  assert.deepEqual(catalog.engines, ['gguf'])
  assert.deepEqual(catalog.models.map(m => [m.id, m.profile, m.name, m.bytes]), [
    ['raccoon-0.6b-v1.2', 'raccoon', 'Raccoon 0.6B v1.2', 444414912],
    ['dictation-polish-0.6b-v8b', 'dictationPolish', 'Dictation Polish 0.6B v8b', 639446880],
    ['agenticasr-refiner-1b', 'agenticAsr', 'AgenticASR Refiner 1B', 688065792],
    ['light-whisper-itn-r2', 'lightWhisper', 'Light Whisper ITN r2', 639446720],
  ])
  assert.deepEqual(
    LOCAL_MODEL_NAMES,
    Object.fromEntries(allLocalModels.map(m => [m.id, m.name])),
  )
  for (const spec of ggufModels) {
    assert.equal(spec.id, spec.model.id)
    assert.equal(spec.engine, 'gguf')
    assert.equal(spec.model.source?.type, 'huggingface')
    assert.match(spec.model.source?.revision ?? '', /^[0-9a-f]{40}$/)
    assert.equal(spec.model.files.length, 1)
    const [file] = spec.model.files
    assert.match(file.path, /\.gguf$/)
    assert.equal(file.path, spec.file)
    assert.equal(file.bytes, spec.bytes)
    assert.match(file.sha256, /^[0-9a-f]{64}$/)
  }
  assert.equal(mlxModels.length, 1)
  const [mlxSpec] = mlxModels
  assert.equal(mlxSpec.id, 'agenticasr-refiner-1b-mlx')
  assert.equal(mlxSpec.bytes, 685_656_195)
  assert.equal(mlxSpec.model.source?.type, 'huggingface')
  assert.match(mlxSpec.model.source?.revision ?? '', /^[0-9a-f]{40}$/)
  assert.equal(mlxSpec.model.files.length, 7)
  for (const file of mlxSpec.model.files) {
    assert.ok('remotePath' in file && file.remotePath?.startsWith('mlx-int4/'))
    assert.match(file.sha256, /^[0-9a-f]{64}$/)
  }
  for (const old of ['qwen2.5-0.5b-instruct', 'qwen2.5-1.5b-instruct']) {
    await assert.rejects(local.manage({ id: old, action: 'download' }, signal), /Unknown local model/)
    await assert.rejects(local.run(old, { text: '开会', instructions: '整理', prefixes: [] }, signal), /Local model unavailable/)
  }
  await local.close()
})

test('dual-engine management switches engines, prepares MLX runtime, persists idle unload, and guards wake', async t => {
  const mlxSpec = mlxModels[0]
  const installed = new Set<string>([mlxSpec.id])
  const persisted: Array<{ engine: string; idleTimeoutMs: number }> = []
  const mlxRuntime = fakePythonRuntime('required')
  const fakeCache: ModelCache = {
    root: '/fake',
    inspect: async model => installed.has(model.id)
      ? { state: 'ready', directory: `/fake/${model.id}`, readOnly: false, storedBytes: model.files.reduce((s, f) => s + f.bytes, 0), totalBytes: model.files.reduce((s, f) => s + f.bytes, 0) }
      : { state: 'missing', directory: `/fake/${model.id}`, readOnly: false, storedBytes: 0, totalBytes: model.files.reduce((s, f) => s + f.bytes, 0) },
    resolve: async model => `/fake/${model.id}`,
    download: async model => { installed.add(model.id); return `/fake/${model.id}` },
    remove: async () => 0,
  }
  const runCalls: string[] = []
  t.mock.method(Inference.prototype, 'run', async (target: { engine: string }) => {
    runCalls.push(target.engine)
    return { text: '', prefixCount: 0 }
  })
  const local = new LocalInstructModels(fakeCache, allLocalModels, {
    engines: ['gguf', 'mlx'],
    mlxRuntime,
    onPersist: state => { persisted.push(state) },
  })
  t.after(() => local.close())

  // Files on disk without an initialized MLX runtime stay unprepared and cannot be woken.
  assert.deepEqual(await local.readyModels(), [])
  assert.equal(await local.wake(mlxSpec.id), false)
  assert.equal(await local.wake(id), false)
  assert.equal(mlxRuntime.installs, 0)
  assert.equal(runCalls.length, 0)

  const switched = await local.manage({ action: 'engine', engine: 'mlx' }, signal)
  assert.equal(switched.engine, 'mlx')
  assert.deepEqual(switched.engines, ['gguf', 'mlx'])
  assert.equal(switched.models.length, 1)
  assert.equal(switched.models[0].phase, 'unprepared')
  assert.equal(switched.models[0].removable, true)
  assert.equal(persisted.at(-1)?.engine, 'mlx')

  // Prepare installs the Python runtime and transitions the existing snapshot to ready.
  await local.manage({ action: 'prepare', id: mlxSpec.id }, signal)
  while (local.entries.find(e => e.id === mlxSpec.id)?.phase === 'preparing') {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.equal(mlxRuntime.installs, 1)
  const prepared = await local.list()
  assert.equal(prepared.runtime, 'ready')
  assert.equal(prepared.models[0].phase, 'ready')
  assert.deepEqual(await local.readyModels(), [{ id: mlxSpec.id, name: mlxSpec.name }])

  // Now wake succeeds for the ready MLX model without downloading anything.
  assert.equal(await local.wake(mlxSpec.id), true)
  assert.deepEqual(runCalls, ['mlx'])

  // Idle timeout validates and persists cleanly.
  await assert.rejects(local.manage({ action: 'idle', idleTimeoutMs: -1 }, signal), /integer/)
  const afterIdle = await local.manage({ action: 'idle', idleTimeoutMs: 60_000 }, signal)
  assert.equal(afterIdle.idleTimeoutMs, 60_000)
  assert.deepEqual(persisted.at(-1), { engine: 'mlx', idleTimeoutMs: 60_000 })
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
  const handle = ctx.plugin(plugin, { dataRoot })
  await handle
  const path = '/api/dictation-refine/local-models'
  assert.ok(routes.has(path))
  const call = (body?: object, type = 'application/json') => routes.get(path)!.fetch(new Request('http://localhost' + path,
    body && { method: 'POST', headers: { 'Content-Type': type }, body: JSON.stringify(body) }))
  assert.equal((await call({}, 'text/plain')).status, 415)
  assert.equal((await call({ action: 'register', id })).status, 400)
  assert.equal((await call({ action: 'engine', engine: 'onnx' })).status, 400)
  assert.equal((await call({ action: 'idle', idleTimeoutMs: -5 })).status, 400)
  assert.equal((await call({ action: 'download', id: '../outside' })).status, 409)
  const catalog = await (await call()).json()
  assert.equal(catalog.supported, !!nativeBinding())
  assert.equal(existsSync(dataRoot), false)
  assert.equal(existsSync(process.env.DSH_HOME), false)
  await handle.dispose()
  assert.equal(routes.size, 0)

  // Explicit relative dataRoot is rejected without falling back to DSH_HOME.
  const bad = ctx.plugin(plugin, { dataRoot: 'relative/path' })
  await bad
  const badCatalog = await (await call()).json()
  assert.equal(badCatalog.supported, false)
  assert.deepEqual(badCatalog.models, [])
  await bad.dispose()

  // Omitted dataRoot falls back to DSH_HOME/dictation-refine.
  const fallback = ctx.plugin(plugin)
  await fallback
  assert.equal((await (await call()).json()).supported, !!nativeBinding())
  await fallback.dispose()

  // A symlinked ancestor in dataRoot is rejected even when the leaf directory exists.
  const realParent = join(dir, 'real-parent')
  mkdirSync(join(realParent, 'sub'), { recursive: true })
  symlinkSync(realParent, join(dir, 'link-parent'))
  const linked = ctx.plugin(plugin, { dataRoot: join(dir, 'link-parent', 'sub') })
  await linked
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
  const inference = t.mock.method(Inference.prototype, 'run', async (target: { engine: 'gguf'; path: string }) => {
    seenPaths.push(target.path)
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

test('two ready models stay warm, refresh idle independently, and evict the least recently used model', async t => {
  const third = ggufModels[2].id
  const cache: ModelCache = {
    root: '/fake',
    inspect: async model => ({ state: 'ready', directory: `/fake/${model.id}`, readOnly: false, storedBytes: bytes, totalBytes: bytes }),
    resolve: async model => `/fake/${model.id}`,
    download: async () => { throw new Error('unexpected download') },
    remove: async () => bytes,
  }
  const local = new LocalInstructModels(cache, ggufModels, { engines: ['gguf', 'mlx'], initialIdleTimeoutMs: 0 })
  t.after(() => local.close())
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const loaded = new Set<Inference>()
  t.mock.getter(Inference.prototype, 'loaded', function (this: Inference) { return loaded.has(this) })
  t.mock.method(Inference.prototype, 'run', async function (this: Inference) {
    loaded.add(this)
    assert.ok(loaded.size <= 2)
    return { text: '', prefixCount: 0 }
  })
  t.mock.method(Inference.prototype, 'stop', async function (this: Inference) { loaded.delete(this) })
  const warm = async () => (await local.list()).models.filter(m => m.warm).map(m => m.id)
  assert.deepEqual(await Promise.all([local.wake(id), local.wake(second.id), local.wake(id)]), [true, true, false])
  assert.deepEqual(await warm(), [id, second.id])
  const other = await local.manage({ action: 'engine', engine: 'mlx' }, signal)
  assert.deepEqual(other.activeModels?.map(m => m.id), [id, second.id])
  await local.manage({ action: 'engine', engine: 'gguf' }, signal)
  const runs = t.mock.method(cache, 'resolve')
  assert.equal(await local.wake(id), false)
  assert.equal(runs.mock.callCount(), 0)
  runs.mock.mockImplementationOnce(async () => { throw new Error('missing file') })
  await assert.rejects(local.run(ggufModels[3].id, null, signal), /missing file/)
  assert.deepEqual(await warm(), [id])
  await local.run(third, null, signal)
  assert.deepEqual(await warm(), [id, third])
  await local.manage({ action: 'idle', idleTimeoutMs: 60_000 }, signal)
  t.mock.timers.tick(40_000)
  await local.edit(id, '再开会', '整理', [], signal)
  t.mock.timers.tick(20_000)
  assert.deepEqual(await warm(), [id])
  await local.manage({ action: 'remove', id, confirmBytes: bytes }, signal)
  assert.equal(loaded.size, 0)
})

test('different models warm in parallel while edits queue behind their own warm-up and abort independently', async t => {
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
  const local = new LocalInstructModels(fakeCache, ggufModels)
  t.after(() => local.close())
  const pending = Promise.withResolvers<{ text: string; prefixCount: number }>()
  const calls: string[] = []
  t.mock.method(Inference.prototype, 'run', async (target: { engine: 'gguf'; path: string }, req: { text: string } | null) => {
    calls.push(`${target.path}:${req?.text ?? 'warm'}`)
    return target.path.includes(id) && !req ? pending.promise : { text: req?.text ?? '', prefixCount: 0 }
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
  await new Promise(resolve => setImmediate(resolve))
  const callsWhileWarming = calls.length
  pending.resolve({ text: '', prefixCount: 0 })
  await warming
  assert.deepEqual(await queuedEdit, { text: '开会', prefixCount: 0 })
  await queuedSwitch
  assert.equal(callsWhileWarming, 2)
  const firstSpec = ggufModels[0]
  const secondSpec = ggufModels[1]
  assert.deepEqual(calls, [
    `${join(`/fake/${id}`, firstSpec.engine === 'gguf' ? firstSpec.file : '')}:warm`,
    `${join(`/fake/${second.id}`, secondSpec.engine === 'gguf' ? secondSpec.file : '')}:warm`,
    `${join(`/fake/${id}`, firstSpec.engine === 'gguf' ? firstSpec.file : '')}:开会`,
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
  const local = new LocalInstructModels(fakeCache, ggufModels)
  await local.list()
  await local.manage({ id, action: 'download' }, signal)
  await assert.rejects(local.manage({ id: second.id, action: 'download' }, signal))
  await local.close()
  assert.equal(aborted, true)
  assert.equal(local.entries[0].phase, 'missing')
})

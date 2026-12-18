import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { ConnectionFetchRoute } from '@deepseek-ai/dsh-client-connection'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import type { SessionHeader } from '@deepseek-ai/dsh-session-persistence'
import type { Domain, DomainGlobalSpec, DomainSpec } from '@deepseek-ai/dsh-storage-domain'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import { mergeTerms, termKey, termMatches, validateTerms, type EffectiveRule, type Rule } from './glossary.js'
import {
  bundledGlossary, currentSource, parseSource, prepareSource, updateSource,
  type Source, type SourceInfo, type StoredSource,
} from './glossary-source.js'

export interface GlossaryVersion {
  workspaceId: string | null
  version: string
}

export interface ResolvedGlossary extends GlossaryVersion {
  rules: EffectiveRule[]
}

export interface GlossaryView extends GlossaryVersion {
  workspaces: { id: string, title: string, path: string }[]
  rules: Rule[]
  inherited: EffectiveRule[]
  base: SourceInfo & { enabled: boolean }
}

interface Layer {
  rev: string
  rules: Rule[]
}

interface GlobalLayer extends Layer {
  enabled: boolean
  snapshot?: StoredSource
}

type Membership = Pick<Context, 'workspaceRegistry' | 'sessionPersistence'>
type GlossaryResult = GlossaryView | ResolvedGlossary | GlossaryVersion
interface GlossaryStore {
  run(input: unknown, signal?: AbortSignal): Promise<GlossaryResult>
}

interface OpenGlossary extends GlossaryStore {
  close(): Promise<void>
}

function fail(code: 'invalid' | 'changed' | 'unavailable' | 'denied' | 'limit'): never {
  throw Object.assign(new Error(code), { code })
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

// The storage domain uses parse for records and safeParse for the null sentinel.
function schema<T>(parse: (value: unknown) => T) {
  return {
    parse,
    safeParse(value: unknown) {
      try { return { success: true as const, data: parse(value) } }
      catch (error) { return { success: false as const, error } }
    },
  } as DomainGlobalSpec<T>['schema']
}

function layer(value: unknown): Layer {
  if (!record(value) || typeof value.rev !== 'string' || !value.rev) fail('invalid')
  return { rev: value.rev, rules: validateTerms(value.rules) }
}

const empty: Layer = { rev: '0', rules: [] }
const initial: GlobalLayer = { ...empty, enabled: true }
// Keep the original Qwen plugin's domain, version and table so all layers stay in place.
const spec = {
  name: 'qwen3_glossary', version: 1,
  global: {
    initial,
    schema: schema((value): GlobalLayer => {
      if (!record(value) || typeof value.enabled !== 'boolean') fail('invalid')
      const global = { ...layer(value), enabled: value.enabled }
      return value.snapshot ? { ...global, snapshot: parseSource(value.snapshot) } : global
    }),
  },
  tables: { workspaces: { valueSchema: schema(layer) } },
} satisfies DomainSpec

function validId(id: unknown): id is string {
  return typeof id === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(id)
}

// Host membership is authoritative even if the active window or path changes.
async function workspaceFor(ctx: Membership, value: unknown) {
  if (!validId(value)) fail('invalid')
  const sessionId = value as SessionHeader['id']
  const lookup = () => ctx.workspaceRegistry.list().filter(ws => ws.sessionIds.includes(sessionId))
  let entries = lookup()
  if (!entries.length) {
    if (!(await ctx.sessionPersistence.stat(sessionId))) fail('unavailable')
    entries = lookup()
  }
  if (entries.length > 1) fail('unavailable')
  return entries[0]?.id ?? null
}

export async function openGlossary(ctx: Membership & Pick<Context, 'storageDomain'>, refresh = updateSource): Promise<OpenGlossary> {
  const bundled = bundledGlossary()
  const domain = await ctx.storageDomain.open(spec)
  try {
    return createStore(ctx, domain, bundled, refresh)
  } catch (error) {
    await domain.close()
    throw error
  }
}

function createStore(ctx: Membership, domain: Domain<typeof spec>, bundled: Source, refresh: typeof updateSource) {
  const local = domain.table('workspaces')
  let global = domain.global.get()
  let snapshot = currentSource(bundled, global.snapshot)
  let base = prepareSource(snapshot)
  const lifetime = new AbortController()
  let tail = Promise.resolve()

  function read(id: string | null) {
    if (id !== null && (!validId(id) || !ctx.workspaceRegistry.get(id as WorkspaceId))) fail('changed')
    const workspace = id === null ? empty : local.get(id) ?? empty
    const version = JSON.stringify([id, base.info.name, global.rev, workspace.rev])
    return { version, workspace, defaults: global.enabled ? base.rules : [] }
  }

  function list(workspaceId: string | null): GlossaryView {
    const { version, workspace, defaults } = read(workspaceId)
    return {
      workspaceId, version,
      workspaces: ctx.workspaceRegistry.list().map(({ id, title, path }) => ({ id, title, path })),
      rules: (workspaceId === null ? global : workspace).rules,
      inherited: mergeTerms(defaults, workspaceId === null ? [] : global.rules, []),
      base: { ...base.info, enabled: global.enabled },
    }
  }

  async function saveGlobal(change: { rules: Rule[] } | { enabled: boolean } | { snapshot: Source }) {
    const updated = 'snapshot' in change ? change.snapshot : undefined
    if (updated === snapshot) return
    const prepared = updated ? prepareSource(updated) : base
    const next = { ...global, ...change, rev: randomUUID() }
    await domain.global.set(next)
    global = next
    base = prepared
    if (updated) snapshot = updated
  }

  async function run(input: unknown, signal = lifetime.signal): Promise<GlossaryResult> {
    signal.throwIfAborted()
    lifetime.signal.throwIfAborted()
    if (!record(input)) fail('invalid')
    const { action, workspaceId: id, sessionId, version, enabled } = input
    if (action === 'resolve' || action === 'check') {
      const workspaceId = await workspaceFor(ctx, sessionId)
      signal.throwIfAborted()
      lifetime.signal.throwIfAborted()
      const state = read(workspaceId)
      if (action === 'check') {
        if (workspaceId !== id || version !== state.version) fail('changed')
        return { workspaceId, version }
      }
      return { workspaceId, version: state.version, rules: mergeTerms(state.defaults, global.rules, state.workspace.rules) }
    }
    if (id !== null && !validId(id)) fail('invalid')
    if (action === 'list') return list(id)
    const checkVersion = () => {
      if (version !== read(id).version) fail('changed')
    }

    // Keep downloads outside the queue. Recheck both revisions before publishing a change.
    const enqueue = (commit: () => Promise<void>) => {
      const write = tail.then(async () => {
        signal.throwIfAborted()
        lifetime.signal.throwIfAborted()
        checkVersion()
        await commit()
        return list(id)
      })
      tail = write.then(() => {}, () => {})
      return write
    }

    if (action === 'save') {
      checkVersion()
      const rules = validateTerms(input.rules)
      return enqueue(() => id === null ? saveGlobal({ rules }) : local.put(id, { rev: randomUUID(), rules }))
    }
    if (id !== null) fail('invalid')
    if (action === 'base' && typeof enabled === 'boolean') {
      checkVersion()
      return enqueue(() => saveGlobal({ enabled }))
    }
    if (action !== 'update') fail('invalid')
    checkVersion()
    const updated = await refresh(snapshot, AbortSignal.any([signal, lifetime.signal]))
    return enqueue(() => saveGlobal({ snapshot: updated }))
  }

  return {
    run,
    async close() {
      lifetime.abort()
      await tail
      await domain.close()
    },
  }
}

const statuses = { invalid: 400, duplicate: 400, cycle: 400, limit: 400, changed: 409, update: 502, unavailable: 503 }
function errorCode(error: unknown): keyof typeof statuses {
  if (error instanceof SyntaxError) return 'invalid'
  if (record(error) && typeof error.code === 'string' && Object.hasOwn(statuses, error.code)) {
    return error.code as keyof typeof statuses
  }
  return 'unavailable'
}

// DSH admits only authenticated owners to exact Fetch routes.
export function glossaryRoute(store: GlossaryStore): ConnectionFetchRoute {
  const headers = { 'Cache-Control': 'no-store' }
  return {
    path: '/api/dictation-refine/glossary', methods: ['POST'], requestBody: 'buffered',
    async fetch(request) {
      if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
        return Response.json({ error: 'invalid' }, { status: 415, headers })
      }
      try {
        const body = await request.text()
        if (body.length > 512 * 1024) fail('limit')
        return Response.json(await store.run(JSON.parse(body), request.signal), { headers })
      } catch (error) {
        const code = errorCode(error)
        return Response.json({ error: code }, { status: statuses[code], headers })
      }
    },
  }
}

export function glossaryTool(ctx: Membership & Pick<Context, 'sandboxPolicy'>, store: GlossaryStore) {
  return {
    name: 'dictation_glossary',
    description: 'Manage dictation spelling in this profile or current workspace. Requires full access. List first and pass the returned version. Put sets a spelling, disable masks an inherited spelling, remove restores inheritance. Base and update are global only.',
    parameters: {
      type: 'object', required: ['action', 'scope'], additionalProperties: false,
      properties: {
        action: { type: 'string', enum: ['list', 'put', 'disable', 'remove', 'base', 'update'] },
        scope: { type: 'string', enum: ['global', 'workspace'] },
        version: { type: 'string' }, from: { type: 'string' }, to: { type: 'string' },
        enabled: { type: 'boolean' }, query: { type: 'string' },
      },
    },
    output: { schema: { type: 'string' }, render: (_, value) => [{ type: 'text', text: String(value) }] },
    async execute(input, exec) {
      const session = exec.agent?.session
      if (!session || ctx.sandboxPolicy.resolve({ session }).mode !== 'danger-full-access') fail('denied')
      if (!record(input) || (input.scope !== 'global' && input.scope !== 'workspace')) fail('invalid')
      const { action, version, from, to, query = '' } = input
      if (typeof query !== 'string') fail('invalid')
      const workspaceId = input.scope === 'global' ? null : await workspaceFor(ctx, session.id)
      if (input.scope === 'workspace' && !workspaceId) fail('unavailable')
      const run = async (options: { action: 'list' | 'save' | 'base' | 'update', rules?: Rule[], enabled?: unknown }) => {
        const result = await store.run({ ...options, workspaceId, version }, exec.signal)
        if (!('base' in result)) fail('unavailable')
        return result
      }
      let view = await run({ action: 'list' })
      if (action === 'update' || action === 'base') view = await run({ action, enabled: input.enabled })
      else if (action !== 'list') {
        if (action !== 'put' && action !== 'remove' && action !== 'disable') fail('invalid')
        if (typeof from !== 'string' || !from.trim()) fail('invalid')
        const key = termKey(from)
        const rules = view.rules.filter(item => termKey(item.from) !== key)
        if (action === 'remove' && rules.length === view.rules.length) fail('invalid')
        if (action === 'put') {
          if (to !== undefined && typeof to !== 'string') fail('invalid')
          rules.push({ from, to: to ?? from })
        }
        if (action === 'disable') rules.push({ from, to: null })
        view = await run({ action: 'save', rules })
      }
      const needle = termKey(query)
      const match = (rule: Rule) => termMatches(rule, needle)
      return JSON.stringify({ version: view.version, base: view.base, rules: view.rules.filter(match),
        ...(needle && { inherited: view.inherited.filter(match).slice(0, 50) }) })
    },
  } satisfies ToolDefinition
}

export function registerGlossary(ctx: Context) {
  ctx.inject(['storageDomain', 'workspaceRegistry', 'sessionPersistence'], function glossary(scope) {
    // Register immediately, sharing one open across callers. The previous plugin
    // may still own the domain during reload, so a failed open must be retryable.
    let ready: Promise<OpenGlossary | undefined> | undefined
    let closed = false
    const store: GlossaryStore = {
      async run(input, signal) {
        if (closed) fail('unavailable')
        ready ??= openGlossary(scope).catch(() => {
          ready = undefined
          scope.logger.warn('Could not open the dictation glossary')
          return undefined
        })
        const service = await ready
        if (closed || !service) fail('unavailable')
        return service.run(input, signal)
      },
    }
    scope.effect(() => async () => {
      closed = true
      await (await ready)?.close()
    })
    scope.inject(['connection'], child => {
      child.effect(() => child.connection.fetch.register(glossaryRoute(store)))
    })
    scope.inject(['tools', 'sandboxPolicy', 'workspaceRegistry', 'sessionPersistence'], child => {
      child.effect(() => child.tools.register(glossaryTool(child, store)))
    })
  })
}

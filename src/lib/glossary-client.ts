import type { WorkspaceSnapshot, WorkspaceView } from '@deepseek-ai/dsh-api-workspace-controller/client'
import type { SnapshotSelectorHook } from '@deepseek-ai/dsh-client-store'
import type * as ReactModule from 'react'
import { compileTerms, type CompiledTerms, type EffectiveRule, type Rule } from './glossary.js'
import type { GlossaryVersion, GlossaryView, ResolvedGlossary } from './glossary-host.js'

export type ManagerRequest =
  | { action: 'list', workspaceId: string | null }
  | { action: 'save', workspaceId: string | null, version: string, rules: Rule[] }
  | { action: 'base', workspaceId: null, version: string, enabled: boolean }
  | { action: 'update', workspaceId: null, version: string }

type CheckRequest = GlossaryVersion & { action: 'check', sessionId: string }
type ResolveRequest = { action: 'resolve', sessionId: string }
type GlossaryRequest = ManagerRequest | CheckRequest | ResolveRequest

export type GlossaryCatalog = Omit<GlossaryView, 'base'> & {
  base: Pick<GlossaryView['base'], 'name' | 'updatedAt' | 'count' | 'enabled'>
}

export interface GlossaryScope extends GlossaryVersion {
  sessionId: string
  projection: string | null
  index: CompiledTerms
}

const channelName = 'dsh-dictation-refine-glossary'
const listeners = new Set<() => void>()

function notifyGlossary() {
  refreshGlossary()
  // Only invalidate caches. No dictionary or draft content leaves this tab.
  try {
    const channel = new BroadcastChannel(channelName)
    channel.postMessage('reload')
    channel.close()
  } catch { /* focus and apply both revalidate without BroadcastChannel */ }
}

export function refreshGlossary() {
  for (const listener of listeners) listener()
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function rule(value: unknown): value is Rule {
  return record(value) && typeof value.from === 'string' && !!value.from.trim()
    && (value.to === null || typeof value.to === 'string')
}

function effectiveRule(value: unknown): value is EffectiveRule {
  return rule(value) && 'source' in value
    && (value.source === 'base' || value.source === 'global' || value.source === 'workspace')
    && (!('mixed' in value) || typeof value.mixed === 'boolean')
}

function workspace(value: unknown): value is GlossaryView['workspaces'][number] {
  return record(value) && typeof value.id === 'string' && typeof value.title === 'string' && typeof value.path === 'string'
}

function baseInfo(value: unknown): value is GlossaryCatalog['base'] {
  return record(value) && typeof value.name === 'string' && typeof value.updatedAt === 'string'
    && typeof value.count === 'number' && typeof value.enabled === 'boolean'
}

// A draft only needs the effective rules. A management response must also
// describe the inherited layer and every scope the user can switch to.
export async function readGlossaryResponse(action: GlossaryRequest['action'], response: Response) {
  if (!response.ok) {
    const error: unknown = await response.json().catch(() => undefined)
    const code = response.status === 403 ? 'denied'
      : record(error) && typeof error.error === 'string' ? error.error : 'unavailable'
    throw Object.assign(new Error(code), { code })
  }
  const result: unknown = await response.json()
  if (!record(result)) throw new Error('unavailable')
  const { workspaceId, version, rules, inherited, base, workspaces } = result
  if ((workspaceId !== null && typeof workspaceId !== 'string') || typeof version !== 'string') throw new Error('unavailable')
  if (action === 'check') return { workspaceId, version } satisfies GlossaryVersion
  if (!Array.isArray(rules)) throw new Error('unavailable')
  if (action === 'resolve') {
    if (!rules.every(effectiveRule)) throw new Error('unavailable')
    return { workspaceId, version, rules } satisfies ResolvedGlossary
  }
  if (!rules.every(rule) || !Array.isArray(inherited) || !inherited.every(effectiveRule)
    || !Array.isArray(workspaces) || !workspaces.every(workspace) || !baseInfo(base)) throw new Error('unavailable')
  return { workspaceId, version, rules, inherited, workspaces, base } satisfies GlossaryCatalog
}

export function glossaryRequest(body: ManagerRequest, signal?: AbortSignal): Promise<GlossaryCatalog>
export function glossaryRequest(body: ResolveRequest, signal?: AbortSignal): Promise<ResolvedGlossary>
export function glossaryRequest(body: CheckRequest, signal?: AbortSignal): Promise<GlossaryVersion>
export async function glossaryRequest(body: GlossaryRequest, signal?: AbortSignal) {
  const timeout = AbortSignal.timeout(body.action === 'update' ? 25000 : 8000)
  const response = await fetch(new URL('api/dictation-refine/glossary', document.baseURI), {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, cache: 'no-store',
    body: JSON.stringify(body), signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  })
  const result = await readGlossaryResponse(body.action, response)
  if (['save', 'base', 'update'].includes(body.action)) notifyGlossary()
  return result
}

type WorkspaceCatalog = { readonly items: readonly Pick<WorkspaceView, 'sessionIds' | 'workspaceId'>[] }

export function sessionWorkspace(catalog: WorkspaceCatalog | null | undefined, sessionId: string | undefined): string | null {
  return catalog?.items?.find(item => item.sessionIds?.some(id => id === sessionId))?.workspaceId ?? null
}

// The workspace projection only signals when to refresh. The Host derives the
// effective terms from membership and must agree with any known client scope.
export function useGlossary(
  React: Pick<typeof ReactModule, 'useEffect' | 'useState'>,
  sessionId: string | undefined,
  useWorkspaces: SnapshotSelectorHook<WorkspaceSnapshot>,
): GlossaryScope | undefined {
  const workspaceId = useWorkspaces(state => sessionWorkspace(state, sessionId))
  const [current, set] = React.useState<GlossaryScope>()
  React.useEffect(() => {
    if (!sessionId) return
    let request: AbortController | undefined
    let channel: BroadcastChannel | undefined
    const refresh = async () => {
      request?.abort()
      const controller = request = new AbortController()
      try {
        const result = await glossaryRequest({ action: 'resolve', sessionId }, controller.signal)
        if (controller.signal.aborted) return
        if (workspaceId && result.workspaceId !== workspaceId) { set(undefined); return }
        const { version, rules } = result
        set(prev => prev?.version === version && prev.sessionId === sessionId
          && prev.projection === workspaceId && prev.workspaceId === result.workspaceId ? prev
          : { sessionId, workspaceId: result.workspaceId, projection: workspaceId, version, index: compileTerms(rules) })
      } catch {
        if (!controller.signal.aborted) set(undefined)
      }
    }
    listeners.add(refresh)
    window.addEventListener('focus', refresh)
    try {
      channel = new BroadcastChannel(channelName)
      channel.onmessage = refresh
    } catch { /* optional */ }
    void refresh()
    return () => {
      listeners.delete(refresh)
      window.removeEventListener('focus', refresh)
      channel?.close()
      request?.abort()
    }
  }, [sessionId, workspaceId])
  return current?.sessionId === sessionId && current?.projection === workspaceId ? current : undefined
}

export async function verifyGlossary(
  scope: GlossaryVersion & { sessionId: string },
  request: (body: CheckRequest) => Promise<GlossaryVersion> = glossaryRequest,
) {
  const { sessionId, workspaceId, version } = scope
  const result = await request({ action: 'check', sessionId, workspaceId, version })
  if (result.version !== version || result.workspaceId !== workspaceId) throw new Error('changed')
}

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-connection'
import type { DomainTableSpec } from '@deepseek-ai/dsh-storage-domain'
import { isAbsolute, join } from 'node:path'
import { createAppleBridge, isMacHost } from '../lib/apple.js'
import { listModels, listProviders, polishProvider } from '../lib/provider.js'
import { defaults, needsConsent, readChoice, valid, type Choice, type Preferences, type Settings } from '../lib/preferences.js'
import { buildInstructions, polish } from '../lib/polish.js'
import { echoedReferences, lookupPrefixes } from '../lib/references.js'
import { advisory } from '../lib/advisory.js'

export const name = 'dictation-refine'
export const inject = ['storageDomain', 'connection']

export interface Config {
  dataRoot?: string
}

declare module '@deepseek-ai/cordis' {
  interface Events {
    'miorin/dictation-refine/local-instruct-models'(): Promise<Choice[]>
    'miorin/dictation-refine/local-edit'(id: string, text: string, instructions: string, prefixes: readonly string[],
      signal: AbortSignal): Promise<{ text: string; prefixCount: number }>
  }
}

// Leave schema input intact, including earlier records. Opening the domain never opts a user in.
const valueSchema = {
  parse(value: unknown) { readChoice(value); return value },
  safeParse(value: unknown) {
    try { return { success: true, data: this.parse(value) } }
    catch (error) { return { success: false, error } }
  },
}
class Conflict extends Error {}
class Invalid extends Error {}

export async function apply(ctx: Context, config: Config = {}) {
  const domain = await ctx.storageDomain.open({
    name: 'dictation_refine', version: 1,
    tables: { choices: { valueSchema: valueSchema as DomainTableSpec<string, unknown>['valueSchema'] } },
  })
  const choices = domain.table('choices')
  const macHost = isMacHost()
  const cacheDir = typeof config.dataRoot === 'string' && isAbsolute(config.dataRoot)
    ? join(config.dataRoot, 'apple-helper') : undefined
  const apple = createAppleBridge({ cacheDir })
  let changing = false
  let lifetime = new AbortController()
  ctx.effect(() => async () => { lifetime.abort(); await Promise.all([apple.dispose(), domain.close()]) })

  function plan() {
    const value = choices.get('automatic')
    if (value === undefined) return { revision: 0, preferences: defaults }
    const saved = readChoice(value)
    if (!macHost && saved.preferences.target === 'apple') {
      saved.preferences = { ...saved.preferences, mode: 'raw', target: 'provider', terms: false }
    }
    return saved
  }

  const initial = plan().preferences
  if (macHost && initial.mode !== 'raw' && initial.target === 'apple') apple.warm()

  async function settings(request: Request): Promise<Settings> {
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(10000)])
    const body = request.method === 'POST' ? await request.json().catch(() => null) : undefined
    if (body !== undefined && (!valid(body?.preferences) || !Number.isSafeInteger(body.revision))) throw new Invalid()
    const status = macHost
      ? await apple.probe(signal, { fresh: !body }).catch(() => ({ available: false, reason: 'unavailable' as const }))
      : { available: false }
    const localModels = await ctx.serial('miorin/dictation-refine/local-instruct-models').catch(() => undefined) ?? []
    if (body) {
      const next: Preferences = body.preferences
      const { preferences: prev, revision } = plan()
      if (changing || revision !== body.revision) throw new Conflict()
      if (next.mode !== 'raw' && next.target === 'local' && !localModels.some(item => item.id === next.model)) throw new Invalid()
      if (next.mode !== 'raw' && next.target === 'apple' && !status.available && (prev.target !== 'apple' || prev.mode === 'raw'
        || next.mode === 'auto' && prev.mode !== 'auto')) throw new Invalid()
      if (needsConsent(prev, next)) {
        if (body.consent !== 'transcript' || next.terms && body.termsConsent !== true) throw new Invalid()
        const models = await listModels(ctx, next.provider, signal)
        if (!models.some(item => item.id === next.model)) throw new Invalid()
      }
      signal.throwIfAborted()
      if (changing || revision !== plan().revision || lifetime.signal.aborted) throw new Conflict()
      changing = true
      try {
        await choices.put('automatic', { format: 2, preferences: next, revision: revision + 1 })
        lifetime.abort()
        lifetime = new AbortController()
      } finally { changing = false }
    }
    return {
      ...plan(), macHost, appleAvailable: status.available,
      ...(macHost && !status.available && status.reason && { appleReason: status.reason }),
      providers: listProviders(ctx), localModels,
    }
  }

  async function refine(request: Request) {
    const body = await request.json().catch(() => null)
    if (typeof body?.text !== 'string' || !body.text.trim() || !Number.isSafeInteger(body.revision)
      || (body.trigger !== 'manual' && body.trigger !== 'auto')
      || (body.sessionId !== undefined && typeof body.sessionId !== 'string')
      || (body.workspaceId !== undefined && typeof body.workspaceId !== 'string')) throw new Invalid()
    const { preferences: prefs, revision } = plan()
    if (changing || revision !== body.revision || prefs.mode === 'raw' || (body.trigger === 'auto' && prefs.mode !== 'auto')) {
      throw new Conflict()
    }
    const signal = AbortSignal.any([lifetime.signal, request.signal])
    let termCount = 0
    const result = await polish(body.text, prefs, async (text, stop) => {
      const prefixes = prefs.terms && body.sessionId !== undefined
        ? await lookupPrefixes(ctx, text, body.sessionId, stop, body.workspaceId) : []
      stop.throwIfAborted()
      const prompt = buildInstructions(text)
      const output = prefs.target === 'apple'
        ? await apple.polish(text, prompt, stop, prefixes)
        : prefs.target === 'local'
          ? await ctx.serial('miorin/dictation-refine/local-edit', prefs.model, text, prompt, prefixes, stop)
          : await polishProvider(ctx, prefs.provider, prefs.model, text, prompt, stop, prefixes)
      stop.throwIfAborted()
      if (!output || typeof output.text !== 'string' || !Number.isInteger(output.prefixCount)
        || output.prefixCount < 0 || output.prefixCount > prefixes.length) {
        throw new Error('Invalid dictation response')
      }
      termCount = output.prefixCount
      if (termCount && echoedReferences(output.text, text, prefixes[termCount - 1])) throw new Error('Repeated dictation references')
      return output.text
    }, signal)
    const items = result.status === 'polished' ? advisory(body.text, result.text) : []
    return { ...result, items, termCount }
  }

  for (const page of ['plan', 'settings', 'models', 'polish'] as const) {
    ctx.effect(() => ctx.connection.fetch.register({
      path: `/api/dictation-refine/${page}`, requestBody: 'buffered',
      methods: page === 'settings' ? ['GET', 'POST'] : page === 'polish' ? ['POST'] : ['GET'],
      async fetch(request) {
        const headers = { 'Cache-Control': 'no-store' }
        if (request.method === 'POST' && request.headers.get('content-type')?.split(';')[0].trim() !== 'application/json') {
          return new Response(null, { status: 415, headers })
        }
        try {
          const value = page === 'plan' ? plan() : page === 'polish' ? await refine(request)
            : page === 'settings' ? await settings(request) : {
              models: await listModels(ctx, new URL(request.url).searchParams.get('provider') ?? '',
                AbortSignal.any([request.signal, AbortSignal.timeout(7500)])),
            }
          return Response.json(value, { headers })
        } catch (error) {
          const status = error instanceof Conflict ? 409 : error instanceof Invalid ? 400 : 503
          return new Response(null, { status, headers })
        }
      },
    }))
  }
}

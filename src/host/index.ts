import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-connection'
import type { DomainTableSpec } from '@deepseek-ai/dsh-storage-domain'
import { jsonResponse, readJsonObjectBody, registerFetchRoute } from '@miorin/dsh-http-bridge/host'
import { defineZodLikeSchema } from '@miorin/dsh-plugin-knobs-ui/host'
import { parseIdleTimeoutMs } from '@miorin/local-model-cache'
import { isAbsolute, join } from 'node:path'
import { createAppleBridge, isMacHost } from '../lib/apple.js'
import { LIGHT_WHISPER_PROMPT } from '../lib/local-edit.js'
import { DEFAULT_LOCAL_IDLE_MS, LOCAL_MODEL_CAPACITY, openLocal, type LocalConfig, type LocalRuntimePreferences } from '../lib/local-models.js'
import { listModels, listProviders, polishProvider } from '../lib/provider.js'
import { availableTargets, consentRequests, defaults, readChoice, readPlan, type Choice, type Settings } from '../lib/preferences.js'
import { buildInstructions, frameTranscript, isFidelityPreserved, polish, polishExample, unwrapTranscript } from '../lib/polish.js'
import { echoedReferences, lookupGlossary, noReferences, referenceAllowedTargets, referenceEntryKeys, referencePrefixes } from '../lib/references.js'
import { advisory, summarize, type Advisory } from '../lib/advisory.js'
import {
  LIGHT_WHISPER_ID,
  SPACED_ACRONYMS_ID,
  activeLocalModels,
  activeModels,
  alignPolishedPunctuation,
  attachAdvisoriesToPatches,
  correctDictation,
  createDictationRegistry,
  diffToPatches,
  executionPlan,
  type ModelConfig,
  runPipeline,
  wrapModelMorphism,
} from '../lib/pipeline.js'

export const name = 'dictation-refine'
export const inject = ['storageDomain', 'connection'] satisfies (keyof Context)[]
type PluginContext = Pick<Context, (typeof inject)[number] | 'effect' | 'get' | 'serial'>

export interface Config extends LocalConfig {}

function isLocalRuntimeRecord(value: unknown): value is LocalRuntimePreferences & { kind: 'local-runtime' } {
  if (!value || typeof value !== 'object') return false
  const row = value as { kind?: unknown; engine?: unknown; idleTimeoutMs?: unknown }
  if (row.kind !== 'local-runtime') return false
  if (row.engine !== 'gguf' && row.engine !== 'mlx') return false
  try { parseIdleTimeoutMs(row.idleTimeoutMs, 'Local idleTimeoutMs'); return true } catch { return false }
}

const valueSchema = defineZodLikeSchema<unknown, DomainTableSpec<string, unknown>['valueSchema']>(value => {
  if (isLocalRuntimeRecord(value)) return value
  readChoice(value)
  return value
})
class Conflict extends Error {}
class Invalid extends Error {}

export async function apply(ctx: PluginContext, config: Config = {}) {
  const domain = await ctx.storageDomain.open({
    name: 'dictation_refine', version: 1,
    tables: { choices: { valueSchema } },
  })
  const choices = domain.table('choices')
  const macHost = isMacHost()
  const cacheDir = typeof config.dataRoot === 'string' && isAbsolute(config.dataRoot)
    ? join(config.dataRoot, 'apple-helper') : undefined
  const apple = createAppleBridge({ cacheDir })
  const savedRuntimeRaw = choices.get('local_runtime')
  const savedRuntime = isLocalRuntimeRecord(savedRuntimeRaw)
    ? { initialEngine: savedRuntimeRaw.engine, initialIdleTimeoutMs: savedRuntimeRaw.idleTimeoutMs }
    : { initialIdleTimeoutMs: DEFAULT_LOCAL_IDLE_MS }
  const local = openLocal(ctx, config, {
    ...savedRuntime,
    onPersist: async next => {
      await choices.put('local_runtime', { kind: 'local-runtime', engine: next.engine, idleTimeoutMs: next.idleTimeoutMs })
    },
  })
  let changing = false
  let lifetime = new AbortController()
  ctx.effect(() => async () => { lifetime.abort(); await Promise.all([local.close(), apple.dispose(), domain.close()]) })

  function plan() {
    const value = choices.get('automatic')
    if (value === undefined) return { revision: 0, preferences: defaults }
    const saved = readChoice(value)
    if (!macHost && activeModels(saved.preferences).some(node => node.config.target === 'apple')) {
      saved.preferences = { ...saved.preferences, mode: 'raw' }
    }
    return saved
  }

  const initial = plan().preferences
  if (macHost && activeModels(initial).some(node => node.config.target === 'apple')) apple.warm()

  async function settings(request: Request): Promise<Settings> {
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(10000)])
    const body = request.method === 'POST' ? await request.json().catch(() => null) : undefined
    const update = readPlan(body)
    if (body !== undefined && !update) throw new Invalid()
    const status = macHost
      ? await apple.probe(signal, { fresh: !body }).catch(() => ({ available: false, reason: 'unavailable' as const }))
      : { available: false }
    const localCatalog = await local.list()
    const localSupported = localCatalog.supported
    const localModels = await local.readyModels()
    if (update) {
      const next = update.preferences
      const { preferences: prev, revision } = plan()
      if (changing || revision !== update.revision) throw new Conflict()
      if (!availableTargets(prev, next, status.available, localModels)) throw new Invalid()
      const requests = consentRequests(prev, next)
      if (requests.some(({ config }) => body.consent !== 'transcript' || (config.terms && body.termsConsent !== true)
        || (config.useExamples && body.examplesConsent !== true))) throw new Invalid()
      const catalogs = new Map<string, Choice[]>()
      for (const { config: { provider, model } } of requests) {
        const models = catalogs.get(provider) ?? await listModels(ctx, provider, signal)
        catalogs.set(provider, models)
        if (!models.some(item => item.id === model)) throw new Invalid()
      }
      signal.throwIfAborted()
      if (changing || revision !== plan().revision || lifetime.signal.aborted) throw new Conflict()
      changing = true
      try {
        await choices.put('automatic', { format: 3, preferences: next, revision: revision + 1 })
        lifetime.abort()
        lifetime = new AbortController()
      } finally { changing = false }
    }
    return {
      ...plan(), macHost, appleAvailable: status.available,
      ...(macHost && !status.available && status.reason && { appleReason: status.reason }),
      providers: listProviders(ctx), localSupported, localModels,
    }
  }

  async function refine(request: Request) {
    const body = await request.json().catch(() => null)
    if (typeof body?.text !== 'string' || !body.text.trim() || !Number.isSafeInteger(body.revision)
      || (body.trigger !== 'manual' && body.trigger !== 'auto')
      || (body.selection !== undefined && typeof body.selection !== 'boolean')
      || (body.desktop !== undefined && typeof body.desktop !== 'boolean')
      || (body.sessionId !== undefined && typeof body.sessionId !== 'string')
      || (body.workspaceId !== undefined && typeof body.workspaceId !== 'string')) throw new Invalid()
    const desktop = body.desktop === true
    if (desktop && (body.sessionId || body.workspaceId !== undefined)) throw new Invalid()
    const isSelection = body.selection === true
    const { preferences: prefs, revision } = plan()
    if (changing || revision !== body.revision || prefs.mode === 'raw' || (body.trigger === 'auto' && prefs.mode !== 'auto')) {
      throw new Conflict()
    }
    const signal = AbortSignal.any([lifetime.signal, request.signal])
    const spec = executionPlan(prefs)
    const merge = spec.nodes.some(node => node.enabled && node.morphismId === SPACED_ACRONYMS_ID)
    const models = activeModels(prefs)
    const correct = !isSelection && prefs.dictationCorrections !== false && (desktop || Boolean(body.sessionId || body.workspaceId))
    const scope = desktop && correct
      ? { sessionId: '', desktop: true, dictation: true } as const
      : { sessionId: body.sessionId ?? '', workspaceId: body.workspaceId, ...(correct && { dictation: true }) }
    const { acronyms, references, examples, dictation } = await lookupGlossary(ctx, {
      ...scope,
      acronyms: merge, references: models.some(node => node.config.terms), examples: models.some(node => node.config.useExamples),
    }, signal)
    const notice = merge && !acronyms ? { skippedAcronyms: true } : {}
    if (signal.aborted) return { status: 'cancelled', text: body.text, items: [], ...noReferences }

    const usedTerms = new Set<string>()
    const usedExamples = new Set<string>()
    let included: { termCount: number; exampleCount: number } = noReferences
    let llmStatus: 'polished' | 'unchanged' | 'timeout' | 'failed' | 'cancelled' | undefined
    const allHints: Advisory[] = []
    let deadlineMs: number | undefined

    const modelRun = (config: ModelConfig) => wrapModelMorphism(async (stepText, allowOmitPeriod, stepSignal) => {
      if (stepSignal?.aborted) {
        llmStatus = 'cancelled'
        throw new Error('cancelled')
      }
      deadlineMs ??= Date.now() + prefs.timeoutMs
      const remainingMs = deadlineMs - Date.now()
      if (remainingMs <= 0) {
        llmStatus = 'timeout'
        throw new Error('timeout')
      }
      const callSignal = stepSignal instanceof AbortSignal ? AbortSignal.any([signal, stepSignal]) : signal
      const stepResult = await polish(stepText, { timeoutMs: remainingMs }, async (text, stop) => {
        const prefixes = referencePrefixes(text, config.terms ? references : undefined,
          config.useExamples ? examples : undefined).prefixes
        stop.throwIfAborted()
        const itn = config.target === 'local' && config.model === LIGHT_WHISPER_ID
        const prompt = itn ? LIGHT_WHISPER_PROMPT : buildInstructions(text, isSelection)
        const output = config.target === 'local'
          ? await local.edit(config.model, text, prompt, prefixes, stop,
              itn ? undefined : { framedText: frameTranscript(text).prompt, example: polishExample(text) })
          : config.target === 'apple'
            ? await apple.polish(text, prompt, stop, prefixes)
            : await polishProvider(ctx, config.provider, config.model, text, prompt, stop, prefixes)
        stop.throwIfAborted()
        if (!output || typeof output.text !== 'string' || !Number.isInteger(output.prefixCount)
          || output.prefixCount < 0 || output.prefixCount > prefixes.length) {
          throw new Error('Invalid dictation response')
        }
        if (output.prefixCount > 0) {
          const usage = referenceEntryKeys(prefixes[output.prefixCount - 1])
          for (const key of usage.termKeys) usedTerms.add(key)
          for (const key of usage.exampleKeys) usedExamples.add(key)
          included = { termCount: usedTerms.size, exampleCount: usedExamples.size }
        }
        const cleaned = unwrapTranscript(output.text, text)
        if (!cleaned.trim()) throw new Error('Empty dictation model response')
        if (output.prefixCount && echoedReferences(cleaned, text, prefixes[output.prefixCount - 1])) {
          throw new Error('Repeated dictation references')
        }
        const allowedTargets = output.prefixCount > 0 ? referenceAllowedTargets(prefixes[output.prefixCount - 1]) : undefined
        if (!isFidelityPreserved(cleaned, text, allowedTargets)) return text
        return cleaned
      }, callSignal)
      llmStatus = stepResult.status
      if (stepResult.status === 'cancelled' || stepResult.status === 'timeout' || stepResult.status === 'failed') {
        throw new Error(stepResult.status)
      }
      let edited = stepResult.text
      if (!/^\s/u.test(stepText)) edited = edited.trimStart()
      if (!/\s$/u.test(stepText)) edited = edited.trimEnd()
      const aligned = alignPolishedPunctuation(stepText, edited, {
        smartOmitPeriod: allowOmitPeriod,
        selection: isSelection,
      }).text
      if (aligned === stepText) return { patches: [] }
      const hints = advisory(stepText, aligned)
      allHints.push(...hints)
      const patches = attachAdvisoriesToPatches(diffToPatches(stepText, aligned), hints)
      return { patches }
    }, { chunkModel: config.chunkModel, smartOmitPeriod: prefs.smartOmitPeriod })

    const registry = createDictationRegistry(modelRun)

    const corrected = correct && dictation ? await correctDictation(body.text, dictation) : undefined
    const result = await runPipeline(corrected?.output ?? body.text, spec, registry, {
      signal,
      scopeId: body.workspaceId ?? null,
      resolveRef: (kind, id) => kind === 'acronyms' && id === 'active' ? acronyms : undefined,
    })

    if (signal.aborted || llmStatus === 'cancelled') {
      return { status: 'cancelled', text: body.text, items: [], ...noReferences }
    }
    if (result.aborted || llmStatus === 'timeout' || llmStatus === 'failed') {
      const reason = llmStatus === 'timeout' ? 'timeout' : 'failed'
      if (corrected) {
        return { status: 'polished', modelFallback: reason, text: corrected.output, trace: corrected, items: [], ...included }
      }
      return { status: reason, text: body.text, items: [], ...included }
    }
    const trace = corrected ? { ...result, original: body.text, steps: [...corrected.steps, ...result.steps] } : result
    if (trace.output === body.text) {
      return { status: 'unchanged', text: body.text, items: [], ...included, ...notice }
    }
    const items = summarize(allHints)
    return { status: 'polished', text: trace.output, items, ...included, trace, ...notice }
  }

  for (const page of ['plan', 'settings', 'models', 'polish'] as const) {
    registerFetchRoute(ctx, {
      path: `/api/dictation-refine/${page}`,
      requestBody: 'buffered',
      methods: page === 'settings' ? ['GET', 'POST'] : page === 'polish' ? ['POST'] : ['GET'],
      async handle(request, { url, signal }) {
        const headers = { 'Cache-Control': 'no-store' }
        if (request.method === 'POST' && request.headers.get('content-type')?.split(';')[0].trim() !== 'application/json') {
          return new Response(null, { status: 415, headers })
        }
        try {
          const value = page === 'plan' ? plan() : page === 'polish' ? await refine(request)
            : page === 'settings' ? await settings(request) : {
              models: await listModels(ctx, url.searchParams.get('provider') ?? '',
                AbortSignal.any([signal, AbortSignal.timeout(7500)])),
            }
          return jsonResponse(value)
        } catch (error) {
          const status = error instanceof Conflict ? 409 : error instanceof Invalid ? 400 : 503
          return new Response(null, { status, headers })
        }
      },
    })
  }

  const localActions = new Set(['warm', 'cancel', 'download', 'prepare', 'remove'])
  registerFetchRoute(ctx, {
    path: '/api/dictation-refine/local-models',
    methods: ['GET', 'POST'],
    requestBody: 'buffered',
    async handle(request, { signal }) {
      const headers = { 'Cache-Control': 'no-store' }
      if (request.method === 'GET') return jsonResponse(await local.list())
      const body = await readJsonObjectBody(request, {
        formatError: failure => new Response(null, { status: failure.status, headers }),
      })
      if (!body.ok) return body.response
      const input = body.value
      if (input.action === 'wake') {
        const current = plan().preferences
        if (current.mode === 'auto') {
          const models = [...new Set(activeLocalModels(current))].slice(0, LOCAL_MODEL_CAPACITY)
          for (const id of models) void local.wake(id).catch(() => {})
        }
        return jsonResponse({ ok: true })
      }
      if (input.action === 'engine') {
        if (input.engine !== 'gguf' && input.engine !== 'mlx') return new Response(null, { status: 400, headers })
        try { return jsonResponse(await local.manage(input, signal)) }
        catch { return new Response(null, { status: 409, headers }) }
      }
      if (input.action === 'idle') {
        try { parseIdleTimeoutMs(input.idleTimeoutMs, 'Local idleTimeoutMs') }
        catch { return new Response(null, { status: 400, headers }) }
        try { return jsonResponse(await local.manage(input, signal)) }
        catch { return new Response(null, { status: 409, headers }) }
      }
      if (typeof input.id !== 'string' || typeof input.action !== 'string' || !localActions.has(input.action)) {
        return new Response(null, { status: 400, headers })
      }
      try { return jsonResponse(await local.manage(input, signal)) }
      catch { return new Response(null, { status: 409, headers }) }
    },
  })
}

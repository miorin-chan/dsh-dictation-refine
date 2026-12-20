import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { ConnectionFetchRoute } from '@deepseek-ai/dsh-client-connection'
import type { DomainTableSpec } from '@deepseek-ai/dsh-storage-domain'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import { applyRules } from '../lib/cleanup.js'
import { appleAvailable, isMacHost, polishApple } from '../lib/apple.js'
import { listModels, listProviders, polishProvider } from '../lib/provider.js'
import { defaults, disablesAutoPolish, isPreferences, manualPreferences, needsConsent, parseStoredPreferences,
  type Preferences, type SettingsSnapshot } from '../lib/preferences.js'
import { polish } from '../lib/polish.js'
import { advisory } from '../lib/advisory.js'
import { manualOnly, speechRoute } from './speech.js'

type Transform = (text: string) => string | Promise<string>
type Advise = (items: ReturnType<typeof advisory>) => void
type Retry = (ticket: string) => void
declare module '@deepseek-ai/cordis' {
  interface Events {
    'miorin/speech/transform'(signal?: AbortSignal, advise?: Advise, retry?: Retry, refined?: () => void): Transform | undefined
    'miorin/speech/async'(): boolean | undefined
  }
}

type Preference = { enabled: boolean }
type RecordValue = Preference & { preferences?: Preferences; revision?: number; consent?: 'full-transcript' }
type Operation = { action: 'list' } | ({ action: 'set' } & Preference)
class Conflict extends Error {}
class Invalid extends Error {}

function isPreference(value: unknown): value is Preference {
  return !!value && typeof value === 'object' && 'enabled' in value && typeof value.enabled === 'boolean'
}

function operation(input: unknown): Operation {
  if (input && typeof input === 'object' && 'action' in input) {
    if (input.action === 'list') return { action: 'list' }
    if (input.action === 'set' && isPreference(input)) return { action: 'set', enabled: input.enabled }
  }
  throw new TypeError('Expected list or set with a boolean enabled value.')
}

// Domain records use only parse and safeParse in DSH 0.3. Keep the validator
// local so this linked plugin doesn't need a runtime schema package.
const valueSchema = {
  parse(value: unknown) {
    if (!isPreference(value)) throw new TypeError('Invalid dictation preference')
    if (!('preferences' in value)) return { enabled: value.enabled }
    const preferences = parseStoredPreferences(value.preferences)
    if (!preferences || value.enabled !== (preferences.mode !== 'raw') ||
        !('revision' in value) || typeof value.revision !== 'number' || !Number.isSafeInteger(value.revision) || value.revision < 1) {
      throw new TypeError('Invalid dictation settings')
    }
    return { enabled: value.enabled, preferences, revision: value.revision,
      ...('consent' in value && value.consent === 'full-transcript' && { consent: value.consent }) }
  },
  safeParse(value: unknown) {
    try { return { success: true, data: this.parse(value) } }
    catch (error) { return { success: false, error } }
  },
}

// Only inspect the original owner's open handle. Never open, write, close or
// contend for the model domain. A user choice here always wins, including off.
function legacyPreference(ctx: Context): Preference | undefined {
  try {
    const old = ctx.storageDomain.get('qwen3_asr')?.table('choices').get('voice')
    if (old && typeof old === 'object' && 'cleanup' in old && typeof old.cleanup === 'boolean') {
      return { enabled: old.cleanup }
    }
  } catch { /* The engine might be unloading. Retry on the next read. */ }
}

async function openAutomatic(ctx: Context) {
  const domain = await ctx.storageDomain.open({
    name: 'dictation_refine', version: 1,
    tables: { choices: { valueSchema: valueSchema as DomainTableSpec<string, RecordValue>['valueSchema'] } },
  })
  const choices = domain.table('choices')
  const key = 'automatic'
  const macHost = isMacHost()
  let closed = false
  let editing = 0
  let migration: Promise<void> | undefined
  let changes = new AbortController()
  let last: SettingsSnapshot['last']
  const asyncSupported = () => ctx.bail('miorin/speech/async') === true

  // The other plugin can start before or after this one. Copy at most once,
  // when first available, and serialize any explicit edit behind that copy.
  function current(): RecordValue {
    const saved = choices.get(key)
    if (saved) return saved
    const old = legacyPreference(ctx)
    if (old && !migration && !editing && !closed) {
      migration = choices.put(key, old).catch(() => {
        ctx.logger.warn('Could not import the previous dictation preference')
      }).finally(() => { migration = undefined })
    }
    return old ?? { enabled: false }
  }

  function choice() {
    const saved = current()
    const preferences = saved.preferences ?? defaults(saved.enabled)
    // Earlier consent covered only filtered, rule-edited text. Keep the target available for re-selection.
    const renewConsent = preferences.mode === 'provider' && saved.consent !== 'full-transcript'
    // A profile may move back to its Mac. Only an explicit change replaces the stored selection.
    const effective = renewConsent || (preferences.mode === 'apple' && !macHost)
      ? { ...preferences, mode: 'raw' as const } : preferences
    return { preferences: effective, revision: saved.revision ?? 0, ...(renewConsent && { renewConsent: true }) }
  }

  async function save(next: Preferences, expected: number, signal: AbortSignal) {
    if (editing || closed) throw new Conflict()
    editing++
    try {
      if (migration) await migration
      signal.throwIfAborted()
      if (closed || choice().revision !== expected) throw new Conflict()
      await choices.put(key, { enabled: next.mode !== 'raw', preferences: next, revision: expected + 1,
        ...(next.mode === 'provider' && { consent: 'full-transcript' as const }) })
      changes.abort()
      changes = new AbortController()
      last = undefined
    } finally { editing-- }
  }

  // Authenticate a manual request without retaining any speech on the host.
  const secret = randomBytes(32)
  function ticketFor(text: string, revision: number) {
    return createHmac('sha256', secret).update(JSON.stringify([revision, text])).digest()
  }

  async function refine(text: string, prefs: Preferences, signal: AbortSignal) {
    const result = await polish(text, prefs, prefs.mode === 'apple' ? polishApple :
      (input, instructions, stop) => polishProvider(ctx, prefs.provider, prefs.model, input, instructions, stop), signal)
    if (signal.aborted || result.status === 'cancelled') return
    last = result.status
    if (result.status === 'timeout' || result.status === 'failed') return
    let items: ReturnType<typeof advisory> = []
    if (result.status === 'polished') {
      try { items = advisory(text, result.text) } catch { /* Hints never determine which text to keep. */ }
    }
    return { text: result.text, ...(items.length > 0 && { dictationAdvisories: items }) }
  }

  return {
    captureManual() {
      const { preferences, revision } = choice()
      if (closed || editing || (preferences.mode !== 'apple' && preferences.mode !== 'provider')) return
      const signal = changes.signal
      return (text: string) => {
        if (closed || editing || signal.aborted) return
        last = 'manual'
        return ticketFor(text, revision).toString('hex')
      }
    },
    capture(caller?: AbortSignal, advise?: Advise, retry?: Retry, refined?: () => void): Transform | undefined {
      const { preferences: prefs, revision } = choice()
      if (closed || prefs.mode === 'raw') return
      const signal = caller ? AbortSignal.any([caller, changes.signal]) : changes.signal
      return text => {
        if (signal.aborted || closed) return text
        if (prefs.mode === 'rules') {
          const result = applyRules(text, prefs.rules)
          last = result === text ? 'unchanged' : 'rules'
          try { refined?.() } catch { /* Older engines can keep the plain result. */ }
          return result
        }
        if (!caller || !asyncSupported()) { last = 'failed'; return text }
        const offerManual = () => {
          if (retry && text.trim()) retry(ticketFor(text, revision).toString('hex'))
        }
        if (!prefs.autoPolish || manualOnly(ctx)) {
          last = 'manual'
          try { offerManual() } catch { /* An older engine may only accept text. */ }
          return text
        }
        return refine(text, prefs, signal).then(result => {
          if (signal.aborted) return text
          if (result) {
            try { refined?.() } catch { /* Keep optional diagnostics independent of the undo marker. */ }
          }
          try {
            if (!result) offerManual()
            else if (result.dictationAdvisories) advise?.(result.dictationAdvisories)
          } catch { /* Optional metadata must not discard a transcript. */ }
          return result?.text ?? text
        })
      }
    },
    async retry(request: Request) {
      const body = await request.json().catch(() => null)
      if (typeof body?.text !== 'string' || !body.text.trim() || typeof body.ticket !== 'string'
        || !/^[a-f0-9]{64}$/.test(body.ticket)) throw new Invalid()
      const { preferences: prefs, revision } = choice()
      if (closed || editing || (prefs.mode !== 'apple' && prefs.mode !== 'provider')
        || !timingSafeEqual(ticketFor(body.text, revision), Buffer.from(body.ticket, 'hex'))) throw new Conflict()
      const signal = AbortSignal.any([request.signal, changes.signal])
      const result = await refine(body.text, prefs, signal)
      if (signal.aborted) throw new Conflict()
      if (!result) throw new Error('Refinement failed')
      return result
    },
    async run(input: Operation, signal: AbortSignal): Promise<Preference> {
      signal.throwIfAborted()
      const { preferences, revision } = choice()
      if (input.action === 'set' && (revision === 0 || input.enabled !== (preferences.mode !== 'raw'))) {
        // A generic on-switch can never opt the profile into an external provider.
        const mode = input.enabled ? preferences.mode === 'raw' ? 'rules' : preferences.mode : 'raw'
        await save({ ...preferences, mode }, revision, signal)
      }
      return { enabled: choice().preferences.mode !== 'raw' }
    },
    status() {
      const { preferences: { mode, rules, autoPolish } } = choice()
      const manual = manualOnly(ctx)
      return { enabled: mode !== 'raw', mode, rules, ...((mode === 'apple' || mode === 'provider') && { autoPolish: autoPolish && !manual }),
        asyncSupported: manual || asyncSupported(), ...(manual && { manualOnly: true }), last }
    },
    async settings(request: Request): Promise<SettingsSnapshot> {
      const signal = AbortSignal.any([request.signal, AbortSignal.timeout(7500)])
      const update = request.method === 'POST'
      const body = update ? await request.json().catch(() => null) : undefined
      if (update && (!isPreferences(body?.preferences) || !Number.isSafeInteger(body.revision))) throw new Invalid()
      const apple = macHost && await appleAvailable(signal).catch(() => false)
      const manual = manualOnly(ctx)
      const supported = manual || asyncSupported()
      if (update) {
        const next: Preferences = body.preferences
        const { preferences: prev, revision } = choice()
        if (body.revision !== revision) throw new Conflict()
        if (manual && (next.mode === 'rules' || next.autoPolish !== manualPreferences(prev, next).autoPolish)) throw new Invalid()
        const disabling = disablesAutoPolish(prev, next)
        if (!disabling && next.mode === 'apple' && (!supported || !apple)) throw new Invalid()
        if (!disabling && next.mode === 'provider') {
          if (!supported || (needsConsent(prev, next) && body.consent !== 'full-transcript')) throw new Invalid()
          const models = await listModels(ctx, next.provider, signal)
          if (!models.some(m => m.id === next.model)) throw new Invalid()
        }
        await save(next, revision, signal)
      }
      return { ...choice(), retrySupported: true, macHost, appleAvailable: apple, manualOnly: manual,
        asyncSupported: supported, providers: listProviders(ctx), last }
    },
    migrate: current,
    async close() {
      closed = true
      changes.abort()
      await domain.close()
    },
  }
}

type Run = Awaited<ReturnType<typeof openAutomatic>>['run']

function route(run: Run): ConnectionFetchRoute {
  const headers = { 'Cache-Control': 'no-store' }
  return {
    path: '/api/dictation-refine/automatic', methods: ['GET', 'POST'], requestBody: 'buffered',
    async fetch(request) {
      let input: Operation = { action: 'list' }
      if (request.method === 'POST') {
        if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
          return Response.json({ error: 'invalid' }, { headers, status: 415 })
        }
        try { input = operation(await request.json()) }
        catch { return Response.json({ error: 'invalid' }, { headers, status: 400 }) }
      }
      try { return Response.json(await run(input, request.signal), { headers }) }
      catch { return Response.json({ error: 'unavailable' }, { headers, status: 503 }) }
    },
  }
}

function tool(ctx: Context, run: Run, status: () => unknown): ToolDefinition {
  return {
    name: 'dictation_cleanup',
    description: 'Check if automatic dictation processing is enabled. Turning it on from off selects local rules only. Select model processing explicitly in plugin settings. Changes require full access.',
    parameters: {
      type: 'object', required: ['action'], additionalProperties: false,
      properties: {
        action: { type: 'string', enum: ['list', 'set'] },
        enabled: { type: 'boolean', description: 'Required for set.' },
      },
    },
    output: { schema: { type: 'string' }, render: (_, text) => [{ type: 'text', text: String(text) }] },
    async execute(args, exec) {
      const input = operation(args)
      if (input.action === 'set' && (!exec.agent || ctx.sandboxPolicy.resolve({ session: exec.agent.session }).mode !== 'danger-full-access')) {
        throw new Error('Change automatic cleanup on the Dictation refine plugin page.')
      }
      const result = await run(input, exec.signal)
      return JSON.stringify(input.action === 'list' ? status() : result)
    },
  }
}

export function registerAutomatic(ctx: Context) {
  let service: Awaited<ReturnType<typeof openAutomatic>> | undefined
  const ready = openAutomatic(ctx).then(value => {
    service = value
    value.migrate()
  }).catch(() => { ctx.logger.warn('Could not open dictation preferences') })
  const run: Run = async (input, signal) => {
    await ready
    if (!service) throw new Error('Dictation preferences unavailable')
    return service.run(input, signal)
  }
  ctx.effect(() => async () => { await ready; await service?.close() })
  ctx.on('miorin/speech/transform', (signal, advise, retry, refined) => service?.capture(signal, advise, retry, refined))
  ctx.inject(['connection'], child => {
    child.effect(() => child.connection.fetch.register(route(run)))
    child.effect(() => child.connection.fetch.register(speechRoute(child, () => service?.captureManual())))
    for (const page of ['settings', 'models', 'retry'] as const) {
      child.effect(() => child.connection.fetch.register({
        path: `/api/dictation-refine/${page}`, methods: page === 'models' ? ['GET'] : page === 'retry' ? ['POST'] : ['GET', 'POST'], requestBody: 'buffered',
        async fetch(request) {
          const headers = { 'Cache-Control': 'no-store' }
          if (request.method === 'POST' && request.headers.get('content-type')?.split(';')[0].trim() !== 'application/json') {
            return Response.json({ error: 'invalid' }, { headers, status: 415 })
          }
          try {
            await ready
            if (!service) throw new Error()
            const value = page === 'retry' ? await service.retry(request) : page === 'settings' ? await service.settings(request) : {
              models: await listModels(ctx, new URL(request.url).searchParams.get('provider') ?? '',
                AbortSignal.any([request.signal, AbortSignal.timeout(7500)])),
            }
            return Response.json(value, { headers })
          } catch (error) {
            const status = error instanceof Conflict ? 409 : error instanceof Invalid ? 400 : 503
            return Response.json({ error: status === 409 ? 'stale' : status === 400 ? 'invalid' : 'unavailable' }, { headers, status })
          }
        },
      }))
    }
  })
  ctx.inject(['tools', 'sandboxPolicy'], child => {
    child.effect(() => child.tools.register(tool(child, run, () => service?.status())))
  })
}

import type { Context } from '@deepseek-ai/cordis'
import type { ConnectionFetchRoute } from '@deepseek-ai/dsh-client-connection'
import type { DomainTableSpec } from '@deepseek-ai/dsh-storage-domain'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import { cleanTranscript } from '../lib/cleanup.js'

type Transform = (text: string) => string
declare module '@deepseek-ai/cordis' {
  interface Events {
    'miorin/speech/transform'(): Transform | undefined
  }
}

type Preference = { enabled: boolean }
type Operation = { action: 'list' } | ({ action: 'set' } & Preference)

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
    return { enabled: value.enabled }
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
    tables: { choices: { valueSchema: valueSchema as DomainTableSpec<string, Preference>['valueSchema'] } },
  })
  const choices = domain.table('choices')
  const key = 'automatic'
  let closed = false
  let editing = 0
  let migration: Promise<void> | undefined

  // The other plugin can start before or after this one. Copy at most once,
  // when first available, and serialize any explicit edit behind that copy.
  function current() {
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

  return {
    capture(): Transform | undefined {
      if (closed || !current().enabled) return
      return text => !closed && current().enabled ? cleanTranscript(text) : text
    },
    async run(input: Operation, signal: AbortSignal): Promise<Preference> {
      signal.throwIfAborted()
      if (input.action === 'list') return current()
      // A newly activated provider may expose a legacy value during this write.
      // A concurrent read must not queue an import behind the user's choice.
      editing++
      try {
        if (migration) await migration
        signal.throwIfAborted()
        if (closed) throw new Error('Dictation refine is disabled')
        await choices.put(key, { enabled: input.enabled })
        return current()
      } finally { editing-- }
    },
    migrate: current,
    async close() {
      closed = true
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

function tool(ctx: Context, run: Run): ToolDefinition {
  return {
    name: 'dictation_cleanup',
    description: 'Check automatic cleanup of Chinese hesitations, false starts and spaced English initials when an engine calls the optional text interface at transcription time, currently only Qwen. Changing this profile setting requires full access. Manual draft refinement works for any draft.',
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
      return JSON.stringify(await run(input, exec.signal))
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
  ctx.on('miorin/speech/transform', () => service?.capture())
  ctx.inject(['connection'], child => {
    child.effect(() => child.connection.fetch.register(route(run)))
  })
  ctx.inject(['tools', 'sandboxPolicy'], child => {
    child.effect(() => child.tools.register(tool(child, run)))
  })
}

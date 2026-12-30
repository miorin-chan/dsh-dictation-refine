import type { Context } from '@deepseek-ai/cordis'
import type { LlmModelInfo, LlmProviderInfo, MessageId, RequestMessage, StreamChunk } from '@deepseek-ai/dsh-llm'
import { frameTranscript, polishExample } from './polish.js'

declare module '@deepseek-ai/dsh-llm/types' {
  interface LlmRequestPurposeMap {
    'dictation-refine': true
  }
}

function choice({ id, name }: LlmProviderInfo) {
  return { id, name }
}

export function listProviders(ctx: Pick<Context, 'get'>) {
  return ctx.get('llm')?.listProviders().map(choice) ?? []
}

// listModels has no cancellation parameter. Stop waiting on cancellation even
// if an adapter is still loading its catalog, and never dispatch a late result.
async function cancellable<T>(signal: AbortSignal, run: () => Promise<T>): Promise<T> {
  signal.throwIfAborted()
  let abort: () => void
  const cancelled = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
  })
  try {
    const result = await Promise.race([cancelled, run()])
    signal.throwIfAborted()
    return result
  } finally {
    signal.removeEventListener('abort', abort!)
  }
}

function acceptsText(model: Pick<LlmModelInfo, 'inputModalities'>) {
  return model.inputModalities === undefined || model.inputModalities.includes('text')
}

async function catalog(llm: Context['llm'], provider: string) {
  if (!provider.trim() || !llm.listProviders().some(entry => entry.id === provider)) return []
  return (await llm.listModels(provider))
    .filter(entry => entry.provider === provider && acceptsText(entry))
    .map(choice)
}

export async function listModels(ctx: Pick<Context, 'get'>, provider: string, signal: AbortSignal) {
  const llm = ctx.get('llm')
  signal.throwIfAborted()
  return llm ? cancellable(signal, () => catalog(llm, provider)) : []
}

// DSH permits delta-only adapters. A completed block supersedes the deltas for
// that index, and only a terminal stop can commit the assembled text.
async function readText(stream: AsyncIterable<StreamChunk>, signal: AbortSignal): Promise<string> {
  const blocks = new Map<number, string>()
  const open = new Set<number>()
  let stopped = false
  for await (const chunk of stream) {
    signal.throwIfAborted()
    if (stopped) throw new Error('Unexpected data after model completion')
    switch (chunk.type) {
      case 'usage':
      case 'reasoning-delta':
        break
      case 'block-start':
        if (chunk.blockType === 'text') blocks.set(chunk.index, '')
        else if (chunk.blockType !== 'reasoning') throw new Error('Unexpected model output')
        open.add(chunk.index)
        break
      case 'text-delta':
        blocks.set(chunk.index, (blocks.get(chunk.index) ?? '') + chunk.text)
        break
      case 'block-end':
        if (chunk.block.type === 'text') blocks.set(chunk.index, chunk.block.text)
        else if (chunk.block.type !== 'reasoning') throw new Error('Unexpected model output')
        open.delete(chunk.index)
        break
      case 'finish':
        if (chunk.reason.kind !== 'stop') throw new Error('Unsuccessful model completion')
        stopped = true
        break
      default:
        throw new Error('Unexpected model output')
    }
  }
  const text = [...blocks.values()].join('')
  if (!stopped || open.size || !text.trim()) throw new Error('Incomplete model output')
  return text
}

// There is no tokenizer on PreparedLlmCall. Use a conservative byte estimate
// for optional context only. Reserve a full rewrite and template overhead.
export async function polishProvider(
  ctx: Pick<Context, 'get'>, provider: string, model: string, text: string, instructions: string, signal: AbortSignal,
  prefixes: readonly string[] = [],
) {
  return cancellable(signal, async () => {
    const llm = ctx.get('llm')
    if (!llm || !model.trim() || !text.trim() || !instructions.trim()) throw new Error('Missing dictation model or input')
    const models = await catalog(llm, provider)
    signal.throwIfAborted()
    if (!models.some(entry => entry.id === model)) throw new Error('Dictation model unavailable')

    const call = await llm.prepareCall({ provider, model }, signal, (controls, info) => {
      // DSH orders advertised efforts from least to greatest, including off when supported.
      const effort = info.reasoning?.efforts[0]
      return effort ? { ...controls, reasoningEffort: effort.id } : controls
    })
    signal.throwIfAborted()
    if (call.config.provider !== provider || call.config.model !== model || !acceptsText(call)) {
      throw new Error('Dictation model unavailable')
    }
    const framed = frameTranscript(text).prompt
    const example = polishExample(text)
    const window = call.context?.contextWindow ?? 4096
    const output = Math.max(Buffer.byteLength(text) + 64, call.config.maxTokens ?? 0)
    const baseFixed = 128 + Buffer.byteLength(instructions) + Buffer.byteLength(framed) + output
    const exampleBytes = Buffer.byteLength(example.prompt) + Buffer.byteLength(example.response)
    const useExample = baseFixed + exampleBytes <= window
    const budget = window - baseFixed - (useExample ? exampleBytes : 0)
    let prefixCount = prefixes.length
    while (prefixCount && Buffer.byteLength(prefixes[prefixCount - 1]) > budget) prefixCount--
    const input = prefixCount ? prefixes[prefixCount - 1] + framed : framed
    const messages: RequestMessage[] = useExample
      ? [
          { role: 'user', content: [{ type: 'text', text: example.prompt }] },
          {
            id: 'dictation-refine-example' as MessageId,
            role: 'assistant',
            source: { kind: 'model', provider, model },
            content: [{ type: 'text', text: example.response }],
          },
          { role: 'user', content: [{ type: 'text', text: input }] },
        ]
      : [{ role: 'user', content: [{ type: 'text', text: input }] }]
    const outputText = await readText(call.stream({
      ...call.config,
      purpose: 'dictation-refine',
      system: instructions,
      messages,
      signal,
    }), signal)
    return { text: outputText, prefixCount }
  })
}

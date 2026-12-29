import { summarize, type Advisory } from './advisory.js'
import {
  CHINESE_NUMERALS_ID,
  SPACED_ACRONYMS_ID,
  chunkMorphism,
  createChineseNumeralsDefinition,
  createMorphismRegistry,
  createSpacedAcronymsDefinition,
  diffToPatches,
  runPipeline,
  validateConfig,
  validatePipelineSpec,
  validateRegisteredPipeline,
  type AbortSignalLike,
  type ConfigSchema,
  type MorphismDefinition,
  type MorphismRegistry,
  type Patch,
  type PipelineSpec,
  type PipelineTrace,
  type TextMorphism,
  type TextSpan,
} from '@miorin/text-morphisms/core'
import {
  alignPolishedPunctuation,
  groupSpansForModel,
  parseUtteranceSentences,
} from '@miorin/dsh-voice-dictation'

export {
  CHINESE_NUMERALS_ID,
  SPACED_ACRONYMS_ID,
  alignPolishedPunctuation,
  diffToPatches,
  runPipeline,
  type MorphismRegistry,
  type PipelineSpec,
  type PipelineTrace,
}

export const LLM_POLISH_ID = 'llm-polish'
export const LIGHT_WHISPER_ID = 'light-whisper-itn-r2'

// Shared with the client without importing the host's download/cache code.
export const LOCAL_MODEL_NAMES: Readonly<Record<string, string>> = {
  'raccoon-0.6b-v1.2': 'Raccoon 0.6B v1.2',
  'dictation-polish-0.6b-v8b': 'Dictation Polish 0.6B v8b',
  'agenticasr-refiner-1b': 'AgenticASR Refiner 1B',
  'agenticasr-refiner-1b-mlx': 'AgenticASR Refiner 1B (MLX)',
  [LIGHT_WHISPER_ID]: 'Light Whisper ITN r2',
}
const localSteps = new Map(Object.keys(LOCAL_MODEL_NAMES).map(id => [`local-${id}`, id]))

export const DEFAULT_PIPELINE: PipelineSpec = {
  version: 1,
  nodes: [
    { id: 'acronyms', morphismId: SPACED_ACRONYMS_ID, enabled: true, config: {} },
    { id: 'numerals', morphismId: CHINESE_NUMERALS_ID, enabled: true, config: {} },
    { id: 'llm', morphismId: LLM_POLISH_ID, enabled: true, config: {} },
  ],
}

export type PipelineLabel =
  | 'acronyms' | 'acronymsDesc'
  | 'numerals' | 'numeralsDesc'
  | 'llmPolish' | 'llmPolishDesc'
  | 'lightWhisper' | 'missingModel'

function canOmitChunkPeriod(text: string, spans: readonly TextSpan[], target: TextSpan): boolean {
  const prevBreak = Math.max(text.lastIndexOf('\n', target.start - 1), text.lastIndexOf('\r', target.start - 1))
  const lineStart = prevBreak < 0 ? 0 : prevBreak + 1
  const nextN = text.indexOf('\n', target.end)
  const nextR = text.indexOf('\r', target.end)
  const lineEnd = nextN < 0 ? (nextR < 0 ? text.length : nextR) : (nextR < 0 ? nextN : Math.min(nextN, nextR))
  const hasSiblingSpan = spans.some(span => span !== target && span.start < lineEnd && span.end > lineStart)
  if (!hasSiblingSpan) return true
  let trimEnd = lineEnd
  while (trimEnd > lineStart && /[ \t]/u.test(text[trimEnd - 1])) trimEnd--
  return target.end === trimEnd && parseUtteranceSentences(text.slice(lineStart, lineEnd)).length <= 1
}

/**
 * Wrap a single-span model morphism so optional `chunkModel` splits long prose
 * into bounded sentence/repair chunks while preserving per-line period rules.
 */
export function wrapModelMorphism(
  call: (text: string, allowOmitPeriod: boolean, signal?: AbortSignalLike) => ReturnType<TextMorphism<Record<string, unknown>>>,
  options: { readonly chunkModel: boolean; readonly smartOmitPeriod: boolean },
): TextMorphism<Record<string, unknown>> {
  if (!options.chunkModel) {
    return (text, _config, ctx) => call(text, options.smartOmitPeriod, ctx?.signal)
  }
  return (text, config, ctx) => {
    const spans = groupSpansForModel(text)
    if (spans.length <= 1) {
      return call(text, options.smartOmitPeriod, ctx?.signal)
    }
    let spanIndex = 0
    const perSpan = chunkMorphism<Record<string, unknown>>(
      (chunk, _cfg, chunkCtx) => {
        const current = spans[spanIndex++]
        const allowOmit = options.smartOmitPeriod && (!current || canOmitChunkPeriod(text, spans, current))
        return call(chunk, allowOmit, chunkCtx?.signal)
      },
      () => spans,
    )
    return perSpan(text, config, ctx)
  }
}

export function createDictationRegistry(
  bindModel?: (localId?: string) => TextMorphism<Record<string, unknown>>,
  t?: (key: PipelineLabel) => string,
  editor?: { ready: ReadonlySet<string>; spec: PipelineSpec; primary?: string },
): MorphismRegistry {
  const baseAcronyms = createSpacedAcronymsDefinition()
  const acronymsDef = {
    ...baseAcronyms,
    maxInstances: 1,
    schema: { fields: [] },
    defaultConfig: {},
    label: t?.('acronyms') ?? baseAcronyms.label,
    description: t?.('acronymsDesc') ?? baseAcronyms.description,
  }
  const baseNumerals = createChineseNumeralsDefinition()
  const numeralsDef = {
    ...baseNumerals,
    maxInstances: 1,
    schema: { fields: [] },
    defaultConfig: {},
    label: t?.('numerals') ?? baseNumerals.label,
    description: t?.('numeralsDesc') ?? baseNumerals.description,
  }
  const unbound = () => { throw new Error('Model executor not bound') }
  const llmDef: MorphismDefinition<Record<string, unknown>> = {
    id: LLM_POLISH_ID,
    label: t?.('llmPolish') ?? 'Model polish',
    description: t?.(editor?.primary === LIGHT_WHISPER_ID ? 'lightWhisper' : 'llmPolishDesc'),
    role: 'rewrite',
    execution: 'model',
    maxInstances: 1,
    schema: { fields: [] },
    defaultConfig: {},
    run: bindModel?.() ?? unbound,
  }
  const definitions = [acronymsDef, numeralsDef, llmDef]
  for (const [id, model] of localSteps) {
    const missing = editor && !editor.ready.has(model)
    // Always keep a saved step editable, even after its weights were removed.
    if (editor && (missing || editor.primary === model) && !editor.spec.nodes.some(node => node.morphismId === id)) continue
    definitions.push({
      ...llmDef, id, label: LOCAL_MODEL_NAMES[model],
      description: missing ? t?.('missingModel') : model === LIGHT_WHISPER_ID ? t?.('lightWhisper') : undefined,
      run: bindModel?.(model) ?? unbound,
    })
  }
  return createMorphismRegistry(definitions)
}

const registry = createDictationRegistry()
type Plan = { readonly pipeline?: PipelineSpec }
const nodeFields = new Set(['id', 'morphismId', 'enabled', 'config'])

export function isValidPipelineSpec(value: unknown): value is PipelineSpec {
  if (!validateRegisteredPipeline(value, registry).ok) return false
  const spec = value as PipelineSpec
  return Object.keys(spec).length === 2 && spec.nodes.every(node => Object.keys(node).every(key => nodeFields.has(key)))
}

const LEGACY_SENTENCE_CHUNKS_ID = 'sentence-chunks'

const LEGACY_SENTENCE_CHUNKS_SCHEMA: ConfigSchema = {
  fields: [
    {
      key: 'trailingPunctuation',
      label: '',
      type: 'enum',
      default: 'keep',
      options: [
        { value: 'keep', label: '' },
        { value: 'strip-period', label: '' },
        { value: 'strip-all', label: '' },
      ],
    },
    { key: 'mergeRepairs', label: '', type: 'boolean', default: true },
    { key: 'minUnits', label: '', type: 'number', default: 8, min: 1, max: 200, integer: true },
    { key: 'maxUnits', label: '', type: 'number', default: 48, min: 4, max: 500, integer: true },
  ],
}

export interface MigratedLegacyPipeline {
  readonly pipeline: PipelineSpec
  readonly smartOmitPeriod: boolean
  readonly chunkModel: boolean
  readonly hadActivePunctuationRewrite: boolean
}

/**
 * Strip a persisted pre-`234c8b6` `sentence-chunks` node and extract its replacement flags.
 *
 * Scope: durable `dictation_refine.choices` reads via `readChoice` only; `POST /settings` (`readPlan`)
 * still rejects `sentence-chunks`.
 * Removal condition: remove after `0.4.0` pre-release profiles have re-saved settings or on the next
 * `dictation_refine` storage domain version bump.
 */
export function migrateLegacyPipeline(value: unknown): MigratedLegacyPipeline | undefined {
  const parsed = validatePipelineSpec(value)
  if (!parsed.ok) return undefined
  const raw = value as { readonly nodes: readonly Record<string, unknown>[] }
  if (Object.keys(raw).length !== 2 || !raw.nodes.every(node => Object.keys(node).every(key => nodeFields.has(key)))) {
    return undefined
  }
  const chunkIndices = parsed.value.nodes.flatMap((node, i) => node.morphismId === LEGACY_SENTENCE_CHUNKS_ID ? [i] : [])
  if (chunkIndices.length !== 1) return undefined
  const chunkIndex = chunkIndices[0]
  const chunkNode = parsed.value.nodes[chunkIndex]
  const config = validateConfig(LEGACY_SENTENCE_CHUNKS_SCHEMA, chunkNode.config)
  if (!config.ok) return undefined
  const nextPipeline: PipelineSpec = {
    version: 1,
    nodes: (raw.nodes.filter((_, i) => i !== chunkIndex) as unknown) as PipelineSpec['nodes'],
  }
  if (!isValidPipelineSpec(nextPipeline)) return undefined
  const llmIndex = parsed.value.nodes.findIndex(node => node.enabled && node.morphismId === LLM_POLISH_ID)
  const stripsTrailingPunct = chunkNode.enabled && config.value.trailingPunctuation !== 'keep'
  return {
    pipeline: nextPipeline,
    smartOmitPeriod: stripsTrailingPunct,
    chunkModel: chunkNode.enabled && llmIndex > chunkIndex,
    hadActivePunctuationRewrite: stripsTrailingPunct,
  }
}

export function resolvePipeline(prefs: Plan): PipelineSpec {
  return prefs.pipeline ?? DEFAULT_PIPELINE
}

function isModel(node: PipelineSpec['nodes'][number]) {
  return registry.get(node.morphismId)?.execution === 'model'
}

export function primaryModelIndex(prefs: Plan): number {
  return resolvePipeline(prefs).nodes.filter(node => node.enabled).findIndex(node => node.morphismId === LLM_POLISH_ID)
}

export function hasActiveRewrite(prefs: Plan): boolean {
  return resolvePipeline(prefs).nodes.some(node =>
    node.enabled && registry.get(node.morphismId)?.role === 'rewrite',
  )
}

export function usesPrimaryModel(prefs: Plan & { mode: string }): boolean {
  return prefs.mode !== 'raw' && primaryModelIndex(prefs) >= 0
}

export function activeLocalModels(prefs: Plan & { mode: string; target: string; model: string }): string[] {
  if (prefs.mode === 'raw') return []
  const ids: string[] = []
  for (const node of resolvePipeline(prefs).nodes) {
    if (!node.enabled) continue
    const id = node.morphismId === LLM_POLISH_ID && prefs.target === 'local' ? prefs.model : localSteps.get(node.morphismId)
    if (id) ids.push(id)
  }
  return ids
}

export function executionPlan(prefs: Plan): PipelineSpec {
  const spec = resolvePipeline(prefs)
  return { ...spec, nodes: spec.nodes.map(node => isModel(node) ? { ...node, onError: 'abort' } : node) }
}

/** Deletions overlap input tokens. Insertions overlap output tokens, even at zero-width input boundaries. */
export function attachAdvisoriesToPatches(
  patches: readonly Patch[],
  items: readonly Advisory[],
): readonly Patch[] {
  if (!items.length || !patches.length) return patches
  let delta = 0
  return patches.map(patch => {
    const start = patch.start + delta
    const end = start + (patch.to?.length ?? 0)
    delta = end - patch.end
    const hits = items.filter(({ removed, added }) =>
      patch.start < patch.end && removed.some(t => t.start < patch.end && patch.start < t.end)
      || start < end && added.some(t => t.start < end && start < t.end))
    if (!hits.length) return patch
    return {
      ...patch,
      meta: {
        ...patch.meta,
        advisories: [
          ...(patch.meta?.advisories ?? []),
          ...summarize(hits).map(({ before: b, after: a }) => ({
            severity: 'warn' as const,
            code: 'advisory',
            message: `${b || '∅'} → ${a || '∅'}`,
          })),
        ],
      },
    }
  })
}

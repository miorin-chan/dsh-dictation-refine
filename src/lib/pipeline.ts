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
  type PipelineNodeSpec,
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
  type PipelineNodeSpec,
  type PipelineSpec,
  type PipelineTrace,
}

export const CORRECTIONS_ID = 'dictation-corrections'

export type DictationMatcher = (text: string) => readonly { start: number; end: number; from: string; to: string }[]

// Keep an independent trace so model failures can discard every subsequent step.
export async function correctDictation(original: string, match: DictationMatcher) {
  const registry = createMorphismRegistry([{
    id: CORRECTIONS_ID, label: 'Personal dictation corrections', role: 'rewrite', execution: 'local-deterministic',
    schema: { fields: [] }, defaultConfig: {},
    run: text => ({ patches: match(text).map(({ start, end, from, to }) => {
      if (!from || text.slice(start, end) !== from || typeof to !== 'string' || !to.trim()) {
        throw new Error('Invalid dictation match')
      }
      return { start, end, to }
    }) }),
  }])
  const trace = await runPipeline(original, { version: 1, nodes: [
    { id: CORRECTIONS_ID, morphismId: CORRECTIONS_ID, enabled: true, config: {} },
  ] }, registry)
  return trace.output === original ? undefined : trace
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

export type ModelConfig = {
  target: 'apple' | 'provider' | 'local'
  provider: string
  model: string
  terms: boolean
  useExamples: boolean
  chunkModel: boolean
}
export type ModelNode = PipelineNodeSpec & { morphismId: typeof LLM_POLISH_ID; config: ModelConfig }
export const DEFAULT_MODEL_CONFIG: ModelConfig = {
  target: 'provider', provider: '', model: '', terms: false, useExamples: false, chunkModel: false,
}

export const DEFAULT_PIPELINE: PipelineSpec = {
  version: 1,
  nodes: [
    { id: 'acronyms', morphismId: SPACED_ACRONYMS_ID, enabled: true, config: {} },
    { id: 'numerals', morphismId: CHINESE_NUMERALS_ID, enabled: true, config: {} },
    { id: 'llm', morphismId: LLM_POLISH_ID, enabled: true, config: DEFAULT_MODEL_CONFIG },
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
  bindModel?: (config: ModelConfig) => TextMorphism<Record<string, unknown>>,
  t?: (key: PipelineLabel) => string,
): MorphismRegistry {
  const baseAcronyms = createSpacedAcronymsDefinition()
  const acronymsDef = {
    ...baseAcronyms,
    schema: { fields: [] },
    defaultConfig: {},
    label: t?.('acronyms') ?? baseAcronyms.label,
    description: t?.('acronymsDesc') ?? baseAcronyms.description,
  }
  const baseNumerals = createChineseNumeralsDefinition()
  const numeralsDef = {
    ...baseNumerals,
    schema: { fields: [] },
    defaultConfig: {},
    label: t?.('numerals') ?? baseNumerals.label,
    description: t?.('numeralsDesc') ?? baseNumerals.description,
  }
  const unbound = () => { throw new Error('Model executor not bound') }
  const llmDef: MorphismDefinition<ModelConfig> = {
    id: LLM_POLISH_ID,
    label: t?.('llmPolish') ?? 'Model polish',
    description: t?.('llmPolishDesc'),
    role: 'rewrite',
    execution: 'model',
    schema: { fields: [
      { key: 'target', label: '', type: 'enum', default: 'provider',
        options: ['apple', 'provider', 'local'].map(value => ({ value, label: value })) },
      ...['provider', 'model'].map(key => ({ key, label: '', type: 'string' as const, default: '', maxLength: 256 })),
      ...['terms', 'useExamples', 'chunkModel'].map(key => ({ key, label: '', type: 'boolean' as const, default: false })),
    ] },
    defaultConfig: DEFAULT_MODEL_CONFIG,
    run: bindModel ? (text, config, ctx) => bindModel(config)(text, config, ctx) : unbound,
  }
  return createMorphismRegistry([acronymsDef, numeralsDef, llmDef])
}

const registry = createDictationRegistry()
const nodeFields = new Set(['id', 'morphismId', 'enabled', 'config'])

function onlyPublicFields(spec: PipelineSpec) {
  return Object.keys(spec).length === 2 && spec.nodes.every(node => Object.keys(node).every(key => nodeFields.has(key)))
}

export function isValidPipelineSpec(value: unknown): value is PipelineSpec {
  if (!validateRegisteredPipeline(value, registry).ok) return false
  const spec = value as PipelineSpec
  return onlyPublicFields(spec) && spec.nodes.every(node => node.morphismId !== LLM_POLISH_ID
    || Object.keys(DEFAULT_MODEL_CONFIG).every(key => node.config[key] !== undefined))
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
  if (!onlyPublicFields(value as PipelineSpec)) return undefined
  const chunkIndices = parsed.value.nodes.flatMap((node, i) => node.morphismId === LEGACY_SENTENCE_CHUNKS_ID ? [i] : [])
  if (chunkIndices.length !== 1) return undefined
  const chunkIndex = chunkIndices[0]
  const chunkNode = parsed.value.nodes[chunkIndex]
  const config = validateConfig(LEGACY_SENTENCE_CHUNKS_SCHEMA, chunkNode.config)
  if (!config.ok) return undefined
  const nextPipeline: PipelineSpec = {
    version: 1,
    nodes: parsed.value.nodes.filter((_, i) => i !== chunkIndex),
  }
  const llmIndex = parsed.value.nodes.findIndex(node => node.enabled && node.morphismId === LLM_POLISH_ID)
  const stripsTrailingPunct = chunkNode.enabled && config.value.trailingPunctuation !== 'keep'
  return {
    pipeline: nextPipeline,
    smartOmitPeriod: stripsTrailingPunct,
    chunkModel: chunkNode.enabled && llmIndex > chunkIndex,
    hadActivePunctuationRewrite: stripsTrailingPunct,
  }
}

/** Convert the old primary and fixed local steps only at the storage boundary. */
export function migrateModelSteps(value: unknown, primary: ModelConfig): PipelineSpec | undefined {
  if (value === undefined) {
    return { version: 1, nodes: DEFAULT_PIPELINE.nodes.map(node => isModel(node) ? { ...node, config: primary } : node) }
  }
  const spec = validatePipelineSpec(value)
  if (!spec.ok || !onlyPublicFields(value as PipelineSpec)) return
  const { nodes } = spec.value
  // An old record could authorize exactly one primary. Never amplify that permission.
  if (new Set(nodes.map(node => node.morphismId)).size !== nodes.length
    || nodes.some(node => Object.keys(node.config).length)) return
  return { version: 1, nodes: nodes.map(node => {
    if (isModel(node)) return { ...node, config: primary }
    const model = localSteps.get(node.morphismId)
    if (!model) return node
    return { ...node, morphismId: LLM_POLISH_ID,
      config: { ...DEFAULT_MODEL_CONFIG, target: 'local', model, chunkModel: primary.chunkModel } }
  }) }
}

type Plan = { readonly mode: string; readonly pipeline: PipelineSpec }

/** Only called on the validated pipeline or an editor draft constructed from its definitions. */
export function isModel(node: PipelineNodeSpec): node is ModelNode {
  return node.morphismId === LLM_POLISH_ID
}

export function hasActiveRewrite(prefs: Pick<Plan, 'pipeline'>): boolean {
  return prefs.pipeline.nodes.some(node => node.enabled && registry.get(node.morphismId)?.role === 'rewrite')
}

export function activeModels(prefs: Plan): ModelNode[] {
  return prefs.mode === 'raw' ? [] : prefs.pipeline.nodes.filter(isModel).filter(node => node.enabled)
}

export function activeLocalModels(prefs: Plan): string[] {
  return activeModels(prefs).flatMap(({ config }) => config.target === 'local' ? [config.model] : [])
}

export function executionPlan({ pipeline }: Plan): PipelineSpec {
  return { ...pipeline, nodes: pipeline.nodes.map(node => isModel(node) ? { ...node, onError: 'abort' } : node) }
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

import { summarize, type Advisory } from './advisory.js'
import {
  SENTENCE_CHUNKS_ID,
  SPACED_ACRONYMS_ID,
  createMorphismRegistry,
  createSentenceChunksDefinition,
  createSpacedAcronymsDefinition,
  diffToPatches,
  runPipeline,
  validateRegisteredPipeline,
  type MorphismRegistry,
  type Patch,
  type PatchMorphismDefinition,
  type PipelineSpec,
  type PipelineTrace,
  type SegmentMorphismDefinition,
  type SentenceChunksConfig,
  type TextMorphism,
} from '@miorin/text-morphisms/core'

export {
  SENTENCE_CHUNKS_ID,
  SPACED_ACRONYMS_ID,
  diffToPatches,
  runPipeline,
  type MorphismRegistry,
  type PipelineSpec,
  type PipelineTrace,
}

export const LLM_POLISH_ID = 'llm-polish'

export const DEFAULT_PIPELINE: PipelineSpec = {
  version: 1,
  nodes: [
    { id: 'acronyms', morphismId: SPACED_ACRONYMS_ID, enabled: true, config: {} },
    { id: 'llm', morphismId: LLM_POLISH_ID, enabled: true, config: {} },
  ],
}

export type PipelineLabel =
  | 'acronyms' | 'acronymsDesc'
  | 'sentenceChunks' | 'sentenceChunksDesc'
  | 'chunkTrailingPunct' | 'chunkTrailingPunctDesc'
  | 'chunkPunctKeep' | 'chunkPunctStripPeriod' | 'chunkPunctStripAll'
  | 'chunkMinUnits' | 'chunkMinUnitsDesc'
  | 'chunkMaxUnits' | 'chunkMaxUnitsDesc'
  | 'chunkMergeRepairs' | 'chunkMergeRepairsDesc'
  | 'llmPolish' | 'llmPolishDesc'

const chunkFieldLabels: Readonly<Record<string, readonly [PipelineLabel, PipelineLabel]>> = {
  trailingPunctuation: ['chunkTrailingPunct', 'chunkTrailingPunctDesc'],
  mergeRepairs: ['chunkMergeRepairs', 'chunkMergeRepairsDesc'],
  minUnits: ['chunkMinUnits', 'chunkMinUnitsDesc'],
  maxUnits: ['chunkMaxUnits', 'chunkMaxUnitsDesc'],
}

const chunkPunctOptionLabels: Readonly<Record<string, PipelineLabel>> = {
  keep: 'chunkPunctKeep',
  'strip-period': 'chunkPunctStripPeriod',
  'strip-all': 'chunkPunctStripAll',
}

export function createDictationRegistry(
  llmRun?: TextMorphism<Record<string, unknown>>,
  t?: (key: PipelineLabel) => string,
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
  const baseChunks = createSentenceChunksDefinition()
  const chunksDef: SegmentMorphismDefinition<SentenceChunksConfig> = {
    ...baseChunks,
    maxInstances: 1,
    label: t?.('sentenceChunks') ?? baseChunks.label,
    description: t?.('sentenceChunksDesc') ?? baseChunks.description,
    schema: {
      fields: baseChunks.schema.fields.map(field => {
        const keys = chunkFieldLabels[field.key]
        const localized = keys
          ? { ...field, label: t?.(keys[0]) ?? field.label, description: t?.(keys[1]) ?? field.description }
          : field
        if (localized.type === 'enum' && localized.key === 'trailingPunctuation') {
          return {
            ...localized,
            options: localized.options.map(opt => {
              const key = chunkPunctOptionLabels[opt.value]
              return key ? { ...opt, label: t?.(key) ?? opt.label } : opt
            }),
          }
        }
        return localized
      }),
    },
  }
  const llmDef: PatchMorphismDefinition<Record<string, unknown>> = {
    id: LLM_POLISH_ID,
    label: t?.('llmPolish') ?? 'Model polish',
    description: t?.('llmPolishDesc'),
    role: 'rewrite',
    execution: 'model',
    maxInstances: 1,
    schema: { fields: [] },
    defaultConfig: {},
    run: llmRun ?? (() => { throw new Error('Model executor not bound') }),
  }
  return createMorphismRegistry([acronymsDef, chunksDef, llmDef])
}

const registry = createDictationRegistry()
type Plan = { readonly pipeline?: PipelineSpec }
const nodeFields = new Set(['id', 'morphismId', 'enabled', 'config'])

export function isValidPipelineSpec(value: unknown): value is PipelineSpec {
  if (!validateRegisteredPipeline(value, registry).ok) return false
  const spec = value as PipelineSpec
  return Object.keys(spec).length === 2 && spec.nodes.every(node => Object.keys(node).every(key => nodeFields.has(key)))
    && spec.nodes.filter(isModel).length <= 1
}

export function resolvePipeline(prefs: Plan): PipelineSpec {
  return prefs.pipeline ?? DEFAULT_PIPELINE
}

function isModel(node: PipelineSpec['nodes'][number]) {
  return registry.get(node.morphismId)?.execution === 'model'
}

export function modelIndex(prefs: Plan): number {
  return resolvePipeline(prefs).nodes.filter(node => node.enabled).findIndex(isModel)
}

export function hasActiveRewrite(prefs: Plan): boolean {
  return resolvePipeline(prefs).nodes.some(node =>
    node.enabled && (
      registry.get(node.morphismId)?.role === 'rewrite'
      || (node.morphismId === SENTENCE_CHUNKS_ID
        && typeof node.config.trailingPunctuation === 'string'
        && node.config.trailingPunctuation !== 'keep')
    ),
  )
}

export function usesModel(prefs: Plan & { mode: string }): boolean {
  return prefs.mode !== 'raw' && modelIndex(prefs) >= 0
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

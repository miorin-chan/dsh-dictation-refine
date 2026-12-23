import {
  SPACED_ACRONYMS_ID,
  createMorphismRegistry,
  createSpacedAcronymsDefinition,
  diffToPatches,
  runPipeline,
  validateRegisteredPipeline,
  type MorphismDefinition,
  type MorphismRegistry,
  type Patch,
  type PipelineSpec,
  type PipelineTrace,
} from '@miorin/text-morphisms/core'

export {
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

export interface PipelineLabels {
  readonly acronyms?: string
  readonly acronymsDesc?: string
  readonly llmPolish?: string
  readonly llmPolishDesc?: string
}

export function createDictationRegistry(
  llmRun?: MorphismDefinition<Record<string, unknown>>['run'],
  labels?: PipelineLabels,
): MorphismRegistry {
  const baseAcronyms = createSpacedAcronymsDefinition()
  const acronymsDef = {
    ...baseAcronyms,
    maxInstances: 1,
    schema: { fields: [] },
    defaultConfig: {},
    ...(labels?.acronyms ? { label: labels.acronyms } : {}),
    ...(labels?.acronymsDesc ? { description: labels.acronymsDesc } : {}),
  }
  const llmDef: MorphismDefinition<Record<string, unknown>> = {
    id: LLM_POLISH_ID,
    label: labels?.llmPolish ?? 'Model polish',
    description: labels?.llmPolishDesc ?? 'Refine phrasing, fillers, self-corrections and context with the selected model.',
    role: 'rewrite',
    execution: 'model',
    maxInstances: 1,
    schema: { fields: [] },
    defaultConfig: {},
    run: llmRun ?? (() => { throw new Error('Model executor not bound') }),
  }
  return createMorphismRegistry([acronymsDef, llmDef])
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

export function usesModel(prefs: Plan & { mode: string }): boolean {
  return prefs.mode !== 'raw' && modelIndex(prefs) >= 0
}

export function executionPlan(prefs: Plan): PipelineSpec {
  const spec = resolvePipeline(prefs)
  return { ...spec, nodes: spec.nodes.map(node => isModel(node) ? { ...node, onError: 'abort' } : node) }
}

/** Attach advisory excerpts to overlapping diff patches using exact excerpt spans in `before`. */
export function attachAdvisoriesToPatches(
  before: string,
  patches: readonly Patch[],
  items: readonly { readonly before: string; readonly after: string }[],
): readonly Patch[] {
  if (!items.length || !patches.length) return patches
  const positioned = items.map(item => {
    const start = item.before ? before.indexOf(item.before) : -1
    return { ...item, start, end: start >= 0 ? start + item.before.length : -1 }
  })
  return patches.map(patch => {
    const hits = positioned.filter(({ start, end }) =>
      start >= 0 && (patch.start === patch.end
        ? patch.start >= start && patch.start <= end
        : patch.start < end && start < patch.end))
    if (!hits.length) return patch
    return {
      ...patch,
      meta: {
        ...patch.meta,
        advisories: [
          ...(patch.meta?.advisories ?? []),
          ...hits.map(({ before: b, after: a }) => ({
            severity: 'warn' as const,
            code: 'advisory',
            message: `${b || '∅'} → ${a || '∅'}`,
          })),
        ],
      },
    }
  })
}

import { resolveDefaultAcronyms } from '@miorin/cs-ai-acronyms'
import {
  SPACED_ACRONYMS_ID,
  createMorphismRegistry,
  createSpacedAcronymsDefinition,
  diffToPatches,
  runPipeline,
  validateConfig,
  validatePipelineSpec,
  type AcronymCatalogueLike,
  type MorphismDefinition,
  type MorphismRegistry,
  type MorphismResult,
  type Patch,
  type PipelineSpec,
  type PipelineTrace,
} from '@miorin/text-morphisms/core'

export {
  SPACED_ACRONYMS_ID,
  diffToPatches,
  runPipeline,
  type AcronymCatalogueLike,
  type MorphismRegistry,
  type PipelineSpec,
  type PipelineTrace,
}

export const LLM_POLISH_ID = 'llm-polish'
const MAX_PIPELINE_NODES = 12

export const DEFAULT_PIPELINE: PipelineSpec = {
  version: 1,
  nodes: [
    {
      id: 'acronyms',
      morphismId: SPACED_ACRONYMS_ID,
      enabled: true,
      config: { catalogueRef: 'active', extraAcronyms: [], disabledAcronyms: [], preselect: true },
    },
    {
      id: 'llm',
      morphismId: LLM_POLISH_ID,
      enabled: true,
      config: {},
    },
  ],
}

let cachedDefaults: AcronymCatalogueLike | undefined

/** Cached fallback CS/AI acronym catalogue used when Draft Glossary is unavailable. */
export function defaultAcronymCatalogue(): AcronymCatalogueLike {
  cachedDefaults ??= resolveDefaultAcronyms()
  return cachedDefaults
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
  const baseAcronyms = createSpacedAcronymsDefinition('active')
  const acronymsDef = {
    ...baseAcronyms,
    ...(labels?.acronyms ? { label: labels.acronyms } : {}),
    ...(labels?.acronymsDesc ? { description: labels.acronymsDesc } : {}),
  }
  const llmDef: MorphismDefinition<Record<string, unknown>> = {
    id: LLM_POLISH_ID,
    label: labels?.llmPolish ?? 'Model polish',
    description: labels?.llmPolishDesc ?? 'Refine phrasing, fillers, self-corrections and context with the selected model.',
    role: 'rewrite',
    execution: 'model',
    schema: { fields: [] },
    defaultConfig: {},
    run: llmRun ?? ((): MorphismResult => ({ patches: [] })),
  }
  return createMorphismRegistry([acronymsDef, llmDef])
}

const validationRegistry = createDictationRegistry()

export function isValidPipelineSpec(value: unknown): value is PipelineSpec {
  const checked = validatePipelineSpec(value)
  if (!checked.ok || checked.value.nodes.length > MAX_PIPELINE_NODES) return false
  return checked.value.nodes.every(node => {
    const def = validationRegistry.get(node.morphismId)
    return !def || validateConfig(def.schema, node.config).ok
  })
}

export function resolvePipeline(prefs: { readonly pipeline?: PipelineSpec }): PipelineSpec {
  return prefs.pipeline ?? DEFAULT_PIPELINE
}

export function hasEnabledMorphism(prefs: { readonly pipeline?: PipelineSpec }, morphismId: string): boolean {
  return resolvePipeline(prefs).nodes.some(node => node.enabled && node.morphismId === morphismId)
}

export function hasActivePass(prefs: { readonly pipeline?: PipelineSpec }): boolean {
  return resolvePipeline(prefs).nodes.some(node => node.enabled)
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

import { defineModel, type Model } from '@miorin/local-model-cache'

export type Profile = 'raccoon' | 'dictationPolish' | 'agenticAsr' | 'lightWhisper'
export type LocalEngineId = 'gguf' | 'mlx'
export type LocalAccelerator = 'metal' | 'vulkan' | 'cpu'
export type LocalRuntimeState =
  | 'ready'
  | 'unchecked'
  | 'checking'
  | 'installing'
  | 'required'
  | 'invalidPython'
  | 'missingNative'

interface BaseLocalInstructModel {
  readonly id: string
  readonly name: string
  readonly profile: Profile
  readonly bytes: number
  readonly model: Model
}

export type LocalInstructModel =
  | (BaseLocalInstructModel & { readonly engine: 'gguf'; readonly file: string })
  | (BaseLocalInstructModel & { readonly engine: 'mlx' })

function single(
  id: string, name: string, profile: Profile, repo: string, revision: string,
  file: string, bytes: number, sha256: string,
): LocalInstructModel {
  return {
    id, name, engine: 'gguf', profile, bytes, file,
    model: defineModel({
      id,
      source: { type: 'huggingface', repo, revision },
      files: [{ path: file, bytes, sha256 }],
    }),
  }
}

function mlxSnapshot(
  id: string, name: string, profile: Profile, repo: string, revision: string,
  subdir: string, entries: readonly (readonly [string, number, string])[],
): LocalInstructModel {
  const files = entries.map(([path, bytes, sha256]) => ({
    path,
    remotePath: `${subdir}/${path}`,
    bytes,
    sha256,
  }))
  const bytes = files.reduce((sum, file) => sum + file.bytes, 0)
  return {
    id, name, engine: 'mlx', profile, bytes,
    model: defineModel({
      id,
      source: { type: 'huggingface', repo, revision },
      files,
    }),
  }
}

// A change of weights gets a distinct cache ID. Never redirect a saved choice.
export const ggufModels: readonly LocalInstructModel[] = [
  single(
    'raccoon-0.6b-v1.2', 'Raccoon 0.6B v1.2', 'raccoon',
    'DictionLabs/Raccoon-0.6B', '3514f3819f029d53458f153a89a44cafe7040836',
    'raccoon-0.6b-v1.2-q5_k_m.gguf', 444_414_912,
    '2fa897d45235ab0568f9b842b8f01dab3a1d9104022f6fa776368f0ce86ec27d',
  ),
  single(
    'dictation-polish-0.6b-v8b', 'Dictation Polish 0.6B v8b', 'dictationPolish',
    'liangyue36/qwen3-0.6b-dictation-polish-GGUF', '1adad3606e0f447ed0fd4a1c665353edca34c372',
    'qwen3-0.6b-polish-v8b-q8_0.gguf', 639_446_880,
    'f02d9c62d249bad358d491ec0864509c7dfe5b370c216f18951282e80a3dfc43',
  ),
  single(
    'agenticasr-refiner-1b', 'AgenticASR Refiner 1B', 'agenticAsr',
    'MigoXV/AgenticASR-Refiner-GGUF', '2680cd2ec627e7ae61d9288b5d6f314cb6af2e6a',
    'AgenticASR-Refiner-Q4_K_M.gguf', 688_065_792,
    '1dcbbbfde39742b213101c0d5fe645bfda18e5c9b693409205c481efbb487758',
  ),
  single(
    'light-whisper-itn-r2', 'Light Whisper ITN r2', 'lightWhisper',
    'yipengsun/light-whisper-itn', '6321f14ff95f4b0bc9f1e4c45e5f67117b72dc38',
    'qwen3-itn-r2-q8_0.gguf', 639_446_720,
    '3ad44828e9a9b5b8245639f62ec233a32c27cae19e5b3bc9c41170733d3d35bd',
  ),
]

export const models = ggufModels

export const mlxModels: readonly LocalInstructModel[] = [
  mlxSnapshot(
    'agenticasr-refiner-1b-mlx', 'AgenticASR Refiner 1B (MLX)', 'agenticAsr',
    'Andrew0425/AgenticASR-Refiner', 'e41ca3654e2fc325f4e015b9127763d4b5ded5b8',
    'mlx-int4', [
      ['chat_template.jinja', 9_062, '7451a05cf1e28a79d97d7c0bc951028c0b1915119bf9046acd06a0e3d931f47c'],
      ['config.json', 1_039, '8aed50ec8aa94f457aa7a6fc2e5c4463b3414964570fac005f1ca8d8ef8dc9bc'],
      ['generation_config.json', 220, 'e7feb60aa6fc1f051c1ac1b780a21598b067f196ba7205e304c024703078af99'],
      ['model.safetensors', 675_711_614, '5f99fc91b86cc8fe7e22194059c88706fdcfa0f6620166e0aa6456ad5c5cc616'],
      ['model.safetensors.index.json', 39_380, 'b892a7333526cd1812513bcc4c5744a4ae6d7830fc84f4047f7a35a9c9c25785'],
      ['tokenizer.json', 9_894_271, '3e065a558a034185fe299917b398685c1facd0169a9eea1e629eb30c171fed81'],
      ['tokenizer_config.json', 609, 'e00d566a4ca85cd0bf0d3ef7325d56dc179bc592a5b80e474446484fcad75d11'],
    ],
  ),
]

export const allLocalModels: readonly LocalInstructModel[] = [...ggufModels, ...mlxModels]

export type LocalEntryPhase =
  | 'missing'
  | 'unprepared'
  | 'checking'
  | 'preparing'
  | 'downloading'
  | 'ready'
  | 'failed'
  | 'invalid'
  | 'removing'

export interface LocalEntry {
  id: string
  name: string
  engine: LocalEngineId
  profile: Profile
  bytes: number
  phase: LocalEntryPhase
  received: number
  removable: boolean
  warm: boolean
}

export interface LocalActiveModel {
  id: string
  name: string
  engine: LocalEngineId
}

export interface LocalCatalogSnapshot {
  supported: boolean
  engine: LocalEngineId
  engines: LocalEngineId[]
  accelerator?: LocalAccelerator
  runtime: LocalRuntimeState
  idleTimeoutMs: number
  storedBytes: number
  activeModels?: LocalActiveModel[]
  models: LocalEntry[]
}

import { defineModel, type Model } from '@miorin/local-model-cache'

export type Profile = 'raccoon' | 'dictationPolish' | 'agenticAsr'

export interface LocalInstructModel {
  readonly id: string
  readonly name: string
  readonly profile: Profile
  readonly bytes: number
  readonly file: string
  readonly model: Model
}

function single(
  id: string, name: string, profile: Profile, repo: string, revision: string,
  file: string, bytes: number, sha256: string,
): LocalInstructModel {
  return {
    id, name, profile, bytes, file,
    model: defineModel({
      id,
      source: { type: 'huggingface', repo, revision },
      files: [{ path: file, bytes, sha256 }],
    }),
  }
}

// A change of weights gets a distinct cache ID. Never redirect a saved choice.
export const models: readonly LocalInstructModel[] = [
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
]

export interface LocalEntry {
  id: string
  name: string
  profile: Profile
  bytes: number
  phase: 'missing' | 'checking' | 'downloading' | 'ready' | 'failed' | 'invalid' | 'removing'
  received: number
  removable: boolean
  warm: boolean
}

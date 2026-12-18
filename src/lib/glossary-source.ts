import { readFileSync } from 'node:fs'
import { validateTerms } from './glossary.js'
import { mixedName, mixedNames, reviewedAliases, speechAliases } from './glossary-zh.js'

interface Release {
  version: string
  updatedAt: string
}

export interface Source {
  software: Release & { words: Record<string, string> }
  ai: Release & { titles: string[] }
  speech: Release & { aliases: Record<string, string> }
  mixed: Release & { names: string[] }
}

export type StoredSource = Pick<Source, 'software' | 'ai'> & Partial<Pick<Source, 'speech' | 'mixed'>>
export type SourceInfo = ReturnType<typeof prepareSource>['info']

// Only public dictionary data crosses the network, on an explicit update.
// Pin every file in a refresh to the same release. Never import upstream code.
const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8')
const categories = ['abbreviates', 'brands', 'general', 'products', 'softwares']
const police = 'made-in-common/case-police'
const lobe = 'lobehub/lobe-icons'
const polish = 'angus-hu-gzy/asr-polish'
const wanxiang = 'amzxyz/rime-wanxiang'
const speechPath = 'asr_polish/data/corrections.json'
const mixedPath = 'dicts/mixed.dict.yaml'
const versionPattern = /^\d{1,6}\.\d{1,6}\.\d{1,6}$/
const newer = (candidate: string, current: string) => candidate.localeCompare(current, 'en', { numeric: true }) > 0
const spelling = (value: string) => value.toLowerCase().replace(/[ .+-]/g, '')
const term = /^[A-Za-z0-9][A-Za-z0-9 .+-]{1,59}$/
const selectedNames = new Set([
  'Anthropic', 'Antigravity', 'Baichuan', 'ChatGLM', 'Claude', 'Cline', 'Codex', 'ComfyUI', 'Copilot',
  'Cursor', 'Dify', 'Doubao', 'Gemini', 'Gradio', 'Grok', 'Hunyuan', 'Kimi', 'Langfuse', 'Midjourney',
  'Mistral', 'Ollama', 'Perplexity', 'Qwen', 'Replit', 'Sora', 'Windsurf', 'Zhipu',
])

function check(ok: unknown): asserts ok {
  if (!ok) throw Object.assign(new Error('Invalid dictionary release'), { code: 'update' })
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function words(value: unknown): value is Record<string, string> {
  return record(value) && Object.values(value).every(item => typeof item === 'string')
}

function strings(value: unknown): value is string[] {
  if (!Array.isArray(value)) return false
  for (const item of value) if (typeof item !== 'string') return false
  return true
}

function releaseData(value: unknown): value is Release & Record<string, unknown> {
  return record(value) && typeof value.version === 'string' && versionPattern.test(value.version)
    && typeof value.updatedAt === 'string' && Number.isFinite(Date.parse(value.updatedAt))
}

function softwareData(value: unknown): value is Source['software'] {
  return releaseData(value) && words(value.words)
}

function aiData(value: unknown): value is Source['ai'] {
  return releaseData(value) && strings(value.titles)
}

function speechData(value: unknown): value is Source['speech'] {
  return releaseData(value) && words(value.aliases)
}

function mixedData(value: unknown): value is Source['mixed'] {
  return releaseData(value) && strings(value.names)
}

function readBundle<T>(path: string, valid: (value: unknown) => value is T): T {
  const data: unknown = JSON.parse(read(path))
  check(valid(data))
  return data
}

const speechBundle = readBundle('../asr-polish.json', speechData)
const mixedBundle = readBundle('../wanxiang.json', mixedData)

export function bundledGlossary(): Source {
  return {
    software: readBundle('../case-police.json', softwareData), ai: readBundle('../lobe-names.json', aiData),
    speech: structuredClone(speechBundle), mixed: structuredClone(mixedBundle),
  }
}

// Older installations may have saved just the two English sources.
export function currentSource(bundled: Source, saved?: StoredSource): Source {
  function current<T extends Release>(local: T, stored?: T) {
    return stored && newer(stored.version, local.version) ? stored : local
  }
  return {
    software: current(bundled.software, saved?.software), ai: current(bundled.ai, saved?.ai),
    speech: current(bundled.speech, saved?.speech), mixed: current(bundled.mixed, saved?.mixed),
  }
}

function snapshot(value: unknown): StoredSource {
  check(record(value) && softwareData(value.software) && aiData(value.ai)
    && (value.speech === undefined || speechData(value.speech))
    && (value.mixed === undefined || mixedData(value.mixed)))
  const { software, ai, speech, mixed } = value
  return { software, ai, ...(speech && { speech }), ...(mixed && { mixed }) }
}

// Validate the entire catalogue before accepting a stored snapshot. Leave
// missing releases absent so the next startup can choose the bundled versions.
export function parseSource(value: unknown): StoredSource {
  const source = snapshot(value)
  prepare(source)
  return source
}

export function prepareSource(value: unknown) {
  return prepare(snapshot(value))
}

function prepare({ software, ai, speech = speechBundle, mixed = mixedBundle }: StoredSource) {
  const releases = [software, ai, speech, mixed]
  const dictionary = new Map<string, string>()
  const pairs = Object.entries(software.words)
  check(pairs.length >= 400 && pairs.length <= 5000 && software.words.github === 'GitHub' && software.words.typescript === 'TypeScript')
  for (const [from, to] of pairs) {
    // The source is trusted for casing and separators only, never rewrites.
    check([from, to].every(s => term.test(s) && s.trim() === s && !s.includes('  '))
      && from === from.toLowerCase() && spelling(from) === spelling(to))
    dictionary.set(from, to)
  }
  check(ai.titles.length >= 250 && ai.titles.length <= 3000
    && ai.titles.includes('DeepSeek') && ai.titles.includes('Qwen'))
  for (const name of ai.titles) {
    check(name.length < 128)
    // A catalogue also contains common words such as Make, Sync and Pi. Only
    // take distinctive casing, multi-word brands or selected single names.
    if (!term.test(name) || name.trim() !== name || name.includes('  ')) continue
    if (!selectedNames.has(name) && !/[a-z0-9][A-Z]| [A-Z]|^[A-Z]{3,}$/.test(name)) continue
    if (!dictionary.has(name.toLowerCase())) dictionary.set(name.toLowerCase(), name)
  }
  // Also accept the spaced spelling when the source only lists its alias.
  for (const name of [...dictionary.values(), 'MLX']) {
    if (!dictionary.has(name.toLowerCase())) dictionary.set(name.toLowerCase(), name)
  }
  const aliases = reviewedAliases(speech.aliases, speechBundle.aliases)
  for (const [from, to] of Object.entries(aliases)) dictionary.set(from, to)
  check(mixed.names.length >= 120 && mixed.names.length <= 2000
    && new Set(mixed.names).size === mixed.names.length && mixed.names.includes('IP地址')
    && mixed.names.includes('AI模型') && mixed.names.includes('Go语言'))
  const beforeMixed = dictionary.size
  for (const name of mixed.names) {
    check(mixedName(name))
    const key = name.toLowerCase()
    // A standalone spelling (e.g. iOS) already matches before Han text and
    // should keep responding to personal exceptions for that shorter form.
    const prefix = key.match(/^[a-z0-9]+/u)?.[0]
    check(prefix)
    if (dictionary.has(prefix)) continue
    check(!dictionary.has(key))
    dictionary.set(key, name)
  }
  const rules = Array.from(dictionary, ([from, to]) => ({ from, to }))
  // Every published spelling must also be a valid personal override or mask.
  for (const rule of rules) validateTerms([rule])
  return {
    rules,
    info: {
      name: `CasePolice ${software.version} · LobeHub ${ai.version} · asr-polish ${speech.version} · Rime Wanxiang ${mixed.version}`,
      url: `https://github.com/${police}/tree/v${software.version}/packages/case-police/dict`,
      aiUrl: `https://github.com/${lobe}/blob/v${ai.version}/src/toc.json`,
      speechUrl: `https://github.com/${polish}/blob/v${speech.version}/${speechPath}`,
      mixedUrl: `https://github.com/${wanxiang}/blob/v${mixed.version}/${mixedPath}`,
      speechCount: Object.keys(aliases).length, mixedCount: dictionary.size - beforeMixed,
      count: rules.length, updatedAt: new Date(Math.max(...releases.map(item => Date.parse(item.updatedAt)))).toISOString(),
    },
  }
}

type Fetcher = (url: string, init: RequestInit) => Promise<Response>

async function download(url: string, signal: AbortSignal, fetcher: Fetcher) {
  const response = await fetcher(url, { signal, redirect: 'error', credentials: 'omit', cache: 'no-store' })
  check(response.ok && response.body)
  const chunks: Uint8Array[] = []
  let size = 0
  for await (const chunk of response.body) {
    size += chunk.byteLength
    check(size <= 768 * 1024)
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString('utf8')
}

export async function updateSource(previous: Source, signal: AbortSignal, fetcher: Fetcher = fetch): Promise<Source> {
  const task = new AbortController()
  const timeout = AbortSignal.any([task.signal, signal, AbortSignal.timeout(20000)])
  const get = (url: string) => download(url, timeout, fetcher)
  const json = async (url: string): Promise<unknown> => JSON.parse(await get(url))
  const npm = async (name: string) => {
    const metadata = await json(`https://registry.npmjs.org/${name}/latest`)
    check(record(metadata) && metadata.license === 'MIT')
    return metadata.version
  }
  const speechVersion = async () => {
    const metadata = await json('https://pypi.org/pypi/asr-polish/json')
    check(record(metadata) && record(metadata.info)
      && metadata.info.name === 'asr-polish' && metadata.info.license_expression === 'MIT')
    return metadata.info.version
  }
  const mixedVersion = async () => {
    const meta = await json(`https://api.github.com/repos/${wanxiang}/releases/latest`)
    check(record(meta) && meta.prerelease === false && meta.draft === false
      && typeof meta.tag_name === 'string' && meta.tag_name.startsWith('v'))
    return meta.tag_name.slice(1)
  }
  const release = async <T extends Release>(current: T, latest: Promise<unknown>, repo: string, license: string,
    load: (root: string) => Promise<Omit<T, keyof Release>>) => {
    const version = await latest
    check(typeof version === 'string' && versionPattern.test(version))
    if (!newer(version, current.version)) return current
    const url = `https://raw.githubusercontent.com/${repo}/v${version}/`
    check((await get(url + 'LICENSE')).trim() === read(`../licenses/${license}.txt`).trim())
    const data = await load(url)
    return { version, updatedAt: new Date().toISOString(), ...data }
  }
  try {
    const [software, ai, speech, mixed] = await Promise.all([
      release(previous.software, npm('case-police'), police, 'case-police-MIT', async root => {
        const files = await Promise.all(categories.map(key => json(`${root}packages/case-police/dict/${key}.json`)))
        const entries: Record<string, string> = Object.create(null)
        for (const file of files) {
          check(words(file) && Object.keys(file).length)
          for (const [key, value] of Object.entries(file)) {
            check(!Object.hasOwn(entries, key))
            entries[key] = value
          }
        }
        return { words: entries }
      }),
      release(previous.ai, npm('@lobehub%2Ficons'), lobe, 'lobe-icons-MIT', async root => {
        const entries = await json(root + 'src/toc.json')
        check(Array.isArray(entries))
        return { titles: entries.map((entry: unknown) => {
          check(record(entry) && typeof entry.title === 'string')
          return entry.title
        }) }
      }),
      release(previous.speech, speechVersion(), polish, 'asr-polish-MIT', async root => {
        const candidates = speechAliases(await json(root + speechPath))
        return { aliases: reviewedAliases(candidates, speechBundle.aliases) }
      }),
      release(previous.mixed, mixedVersion(), wanxiang, 'wanxiang-CC-BY-4.0', async root => ({
        names: mixedNames(await get(root + mixedPath)),
      })),
    ])
    if (software === previous.software && ai === previous.ai && speech === previous.speech && mixed === previous.mixed) return previous
    const next = { software, ai, speech, mixed }
    const { info } = prepareSource(next), old = prepareSource(previous).info
    check(info.count >= old.count * 0.9 && info.speechCount >= old.speechCount * 0.9
      && mixed.names.length >= previous.mixed.names.length * 0.9)
    return next
  } catch {
    throw Object.assign(new Error('Dictionary update failed'), { code: 'update' })
  } finally {
    task.abort()
  }
}

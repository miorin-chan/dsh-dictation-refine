// Shared by the Host and draft review. Only personal layers have a row limit.
export const TERM_LIMIT = 1000
export const TERM_LENGTH = 80
export const TERM_WORDS = 12

export interface Rule {
  from: string
  to: string | null
}

export type TermSource = 'base' | 'global' | 'workspace'

export interface EffectiveRule extends Rule {
  source: TermSource
  mixed?: boolean
}

export interface TermMatch {
  start: number
  end: number
  from: string
  to: string
  source: TermSource
  preselect: boolean
}

export interface CompiledTerms {
  match(text: string, onSpan?: (start: number, end: number) => void): TermMatch[]
  has(from: string): boolean
}

const spaces = /[\p{Zs}\t]+/gu
const foldCase = (text: string) => text.replace(/[A-Z]/g, letter => letter.toLowerCase())

export function termKey(from: string) {
  return foldCase(from.trim().replace(spaces, ' '))
}

const mixedWord = /^([a-z0-9]+)(\p{Script=Han}+)$/u
const spacedWord = (key: string) => key.replace(mixedWord, '$1 $2')

// Search also accepts the spaced spelling as it appears in a draft.
export function termMatches(rule: Rule | null | undefined, needle: string) {
  return [rule?.from, rule?.to].some(value => {
    if (!value) return false
    const key = termKey(value)
    return key.includes(needle) || spacedWord(key).includes(needle)
  })
}

function reject(code: 'invalid' | 'limit' | 'duplicate' | 'cycle'): never {
  throw Object.assign(new Error(code), { code })
}

// Accept literal names, including .NET, Node.js, Qwen3-ASR, C# and Notepad++.
// A separately spoken suffix (notepad ++) needs its own explicit alias.
const word = /^(?:\.net|[\p{L}\p{N}][\p{L}\p{M}\p{N}]*(?:[.-][\p{L}\p{N}][\p{L}\p{M}\p{N}]*)*(?:\+\+|#)?)$/u
const command = /^(?:sudo|rm|rmdir|chmod|chown|mkfs|reboot|shutdown|eval)(?: |$)|^(?:sh|bash|zsh|powershell|cmd|curl|wget|ssh|kubectl|npx) /u
const subcommand = /^(?:git|npm|pnpm|yarn|docker) (?:add|branch|checkout|clean|clone|commit|config|fetch|init|install|merge|pull|push|publish|remove|reset|restore|run|start|status|switch|test|uninstall|update)(?: |$)/u
const script = /^(?:node|python3?) [^ ]+\.(?:[cm]?js|py)(?: |$)/u

function termText(value: unknown) {
  if (typeof value !== 'string' || /[\p{C}\p{Zl}\p{Zp}]/u.test(value)) reject('invalid')
  const text = value.trim()
  if (text.length > TERM_LENGTH || !/\p{L}/u.test(text)) reject('invalid')
  const key = termKey(text)
  const words = key.split(' ')
  if (words.length > TERM_WORDS || command.test(key) || subcommand.test(key) || script.test(key)) reject('invalid')
  if (words.at(-1) === '++') words.pop()
  if (!words.every(part => word.test(part))) reject('invalid')
  return text
}

// Only aliases between distinct keys form edges. A case preference is a terminal,
// and a long but acyclic chain still means one substitution per original span.
export function cycleKeys(rules: Iterable<Rule>) {
  const edges = new Map<string, string>()
  for (const { from, to } of rules) {
    if (to === null || from === to) continue
    const key = termKey(from), target = termKey(to)
    if (key !== target) edges.set(key, target)
  }
  const cycles = new Set<string>()
  for (let key of edges.keys()) {
    const path = new Set<string>()
    while (!path.has(key)) {
      const next = edges.get(key)
      if (next === undefined) break
      path.add(key)
      key = next
    }
    let cyclic = false
    for (const step of path) {
      if (step === key) cyclic = true
      if (cyclic) cycles.add(step)
      edges.delete(step)
    }
  }
  return cycles
}

function parseRule(rule: unknown): Rule {
  if (!rule || typeof rule !== 'object' || Array.isArray(rule) || !('from' in rule) || !('to' in rule)) reject('invalid')
  return { from: termText(rule.from), to: rule.to === null ? null : termText(rule.to) }
}

export function validateTerms(rules: unknown): Rule[] {
  if (!Array.isArray(rules)) reject('invalid')
  if (rules.length > TERM_LIMIT) reject('limit')
  const seen = new Set<string>(), terms: Rule[] = []
  for (const rule of rules) {
    const term = parseRule(rule)
    const key = termKey(term.from)
    if (seen.has(key)) reject('duplicate')
    seen.add(key)
    terms.push(term)
  }
  if (cycleKeys(terms).size) reject('cycle')
  return terms
}

export function mergeTerms(base: readonly Rule[], global: readonly Rule[], workspace: readonly Rule[]): EffectiveRule[] {
  const effective = new Map<string, EffectiveRule>()
  const layers = { base, global, workspace }
  for (const source of ['base', 'global', 'workspace'] as const) {
    for (const { from, to } of layers[source]) {
      const key = termKey(from)
      const old = effective.get(key)
      // Keep ambiguous entries in pre-existing data from overriding the text.
      const conflict = old?.source === source && old.to !== to
      // The two spacings belong to one catalogue row, even after a user
      // overrides or disables it. Explicit spaced entries are independent.
      const mixed = old?.mixed || (source === 'base' && mixedWord.test(key))
      effective.set(key, { from, to: conflict ? null : to, source, ...(mixed && { mixed }) })
    }
  }
  return [...effective.values()]
}

// Non-Han identifiers are indivisible. Han names can occur inside continuous
// speech. Offsets come from matchAll on a length-preserving ASCII case fold.
const token = /`[^`]*`|[/\\@][^\s，。！？；、]*|[\p{Zs}\t]+|\+\+|(?:(?!\p{Script=Han})[\p{L}\p{M}\p{N}_])+|./gsu
const separate = /^[\p{Script=Han}\p{Extended_Pictographic}\s，。！？；：、（）…,;]$/u

interface Token { key: string, start: number }

function boundary(tokens: Token[], index: number, direction: -1 | 1) {
  const adjacent = tokens[index + direction]?.key
  const beyond = tokens[index + 2 * direction]?.key
  // Spaces around an assignment or operator don't make its operands prose.
  if (adjacent === ' ' && beyond && /^[=+<>|&{}]$/u.test(beyond)) return false
  if (!adjacent || separate.test(adjacent)) return true
  if (/\p{Script=Han}/u.test(tokens[index].key) && /^[\p{L}\p{N}]+$/u.test(adjacent)) return true
  // A sentence stop is fine, a file extension, URL query or method call isn't.
  if (direction > 0 ? !/^[.!?:)]$/u.test(adjacent) : adjacent !== '(') return false
  return !beyond || separate.test(beyond)
}

function keepSpacing(from: string, to: string) {
  const gaps = from.match(spaces)
  let i = 0
  return to.replace(spaces, gap => gaps?.[i++] ?? gap)
}

interface Terminal {
  to: string | null
  source: TermSource
  caseOnly: boolean
  technical: boolean
}

interface Trie {
  children: Map<string, Trie>
  rule?: Terminal
}

export function compileTerms(effective: readonly EffectiveRule[]): CompiledTerms {
  const keys = new Set(effective.map(rule => termKey(rule.from)))
  const root: Trie = { children: new Map() }
  const hasPersonal = effective.some(rule => rule.source !== 'base')
  function terminal(key: string) {
    let node = root
    for (const part of key.match(token) ?? []) {
      let child = node.children.get(part)
      if (!child) {
        child = { children: new Map() }
        node.children.set(part, child)
      }
      node = child
    }
    return node
  }

  // Independently valid layers can introduce a cycle when merged. Keep its
  // members as protected spans, just like explicit masks and canonical names.
  const cycles = cycleKeys(effective)
  for (const { from, to, source, mixed } of effective) {
    const key = termKey(from), target = to === null ? null : termKey(to)
    const technical = source === 'base' && /\p{Script=Han}/u.test(key)
    const rule = { to: cycles.has(key) ? null : to, source, caseOnly: key === target, technical }
    terminal(key).rule = rule
    if (mixed && !keys.has(spacedWord(key))) {
      const spaced = rule.caseOnly && rule.to ? rule.to.replace(/^([a-zA-Z0-9]+)/u, '$1 ') : rule.to
      terminal(spacedWord(key)).rule = { ...rule, to: spaced }
    }
    // A target phrase protects its component words but never invents an input
    // definition. Explicit rules for that phrase always take precedence.
    if (target && !keys.has(target)) terminal(target).rule = { to: null, source, technical, caseOnly: false }
  }

  function longest(tokens: Token[], i: number, personalOnly = false) {
    if (!root.children.has(tokens[i].key) || !boundary(tokens, i, -1)) return
    let node: Trie | undefined = root
    let best: { rule: Terminal, last: number } | undefined
    for (let j = i; j < tokens.length; j++) {
      node = node.children.get(tokens[j].key)
      if (!node) break
      const rule = node.rule
      if (rule && (!personalOnly || rule.source !== 'base') && boundary(tokens, j, 1)) best = { rule, last: j }
    }
    return best
  }

  function match(text: string, onSpan?: (start: number, end: number) => void) {
    const tokens = Array.from(foldCase(text).matchAll(token), part => ({
      key: /^[\p{Zs}\t]/u.test(part[0]) ? ' ' : part[0], start: part.index,
    }))
    const changes: TermMatch[] = []
    for (let i = 0; i < tokens.length; i++) {
      const best = longest(tokens, i)
      if (!best) continue
      let { rule, last } = best
      // Han text has no word separators. For example, the public spelling
      // 单元测试 must not swallow a user's 测试用例 in 单元测试用例.
      if (rule.technical && hasPersonal) {
        for (let j = i; j <= last; j++) {
          const personal = longest(tokens, j, true)
          if (personal) {
            i = j
            rule = personal.rule
            last = personal.last
            break
          }
        }
      }
      const start = tokens[i].start, end = tokens[last + 1]?.start ?? text.length
      i = last
      onSpan?.(start, end)
      if (rule.to === null) continue
      const from = text.slice(start, end)
      const to = rule.caseOnly ? keepSpacing(from, rule.to) : rule.to
      if (from !== to) changes.push({ start, end, from, to, source: rule.source, preselect: rule.caseOnly })
    }
    return changes
  }

  return { match, has: from => keys.has(termKey(from)) }
}

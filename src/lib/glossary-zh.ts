// This module reads dictionary data only. Never run a downloaded guard,
// transliteration rule, YAML directive or input method script.
const categories = new Set(['编程语言', '框架工具', '技术术语', 'AI术语', '网络协议', '开发工具'])
const short = new Set('j宋 布署 叠代 跌代 讯练 踢度'.split(' '))
const ambiguous = new Set('神经网路 数据解构 数理结构 反向转播 围服务 达模型 过你和 西语言 狗语言 购语言 西佳佳 服务气 分布市'.split(' '))
const han = /^\p{Script=Han}+$/u

function check(ok: unknown): asserts ok {
  if (!ok) throw Object.assign(new Error('Invalid technical glossary'), { code: 'update' })
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function list(entry: Record<string, unknown>, field: string): unknown[] | undefined {
  if (!Object.hasOwn(entry, field)) return
  const value = entry[field]
  check(Array.isArray(value))
  return value
}

export function speechAliases(data: unknown): Record<string, string> {
  check(record(data) && data.version === 2 && Array.isArray(data.entries)
    && data.entries.length >= 70 && data.entries.length <= 2000)
  const aliases = new Map<string, string>()
  for (const entry of data.entries) {
    check(record(entry))
    const { category, correct, variants } = entry
    check(typeof correct === 'string' && typeof category === 'string' && Array.isArray(variants) && variants.length <= 100)
    if (!categories.has(category)) continue
    const high = list(entry, 'high_variants'), ordinary = list(entry, 'ordinary_variants')
    const context = list(entry, 'context'), strong = list(entry, 'strong_context')
    for (const field of ['guards', 'left_guards']) {
      check(!Object.hasOwn(entry, field) || record(entry[field]))
    }
    for (const variant of variants) {
      check(typeof variant === 'string' && variant.length <= 80)
      // A contextual homophone is not a literal alias. Even a high-confidence
      // reading may have a left or right exclusion, e.g. 蒙提派森.
      if (Object.hasOwn(entry.guards ?? {}, variant) || Object.hasOwn(entry.left_guards ?? {}, variant)
        || ordinary?.includes(variant)) continue
      if (!high?.includes(variant) && (entry.confidence !== 'high' || context || strong)) continue
      if (!/\p{Script=Han}/u.test(variant) || !/^[a-zA-Z\p{Script=Han}]{2,24}$/u.test(variant)) continue
      if (variant.length < 3 && !short.has(variant) || ambiguous.has(variant)) continue
      const key = variant.toLowerCase()
      check(!aliases.has(key) || aliases.get(key) === correct)
      aliases.set(key, correct)
    }
  }
  return Object.fromEntries(aliases)
}

// Published phonetic spellings are reviewed with the plugin. Allow an upstream
// refresh to add only a one-character typo of a reviewed long Chinese term.
export function reviewedAliases(aliases: Record<string, string>, reviewed: Record<string, string>) {
  const targets = new Set(Object.values(reviewed))
  const approved = Object.entries(aliases).filter(([from, to]) => {
    if (Object.hasOwn(reviewed, from)) {
      check(reviewed[from] === to)
      return true
    }
    if (!targets.has(to) || !han.test(from) || !han.test(to) || ambiguous.has(from)) return false
    const chars = [...from], target = [...to]
    return chars.length >= 4 && chars.length === target.length && chars.filter((c, i) => c !== target[i]).length === 1
  })
  const words = Object.fromEntries(approved)
  check(approved.length >= 60 && approved.length <= 1000 && words['给特哈布'] === 'GitHub'
    && words['正则表答式'] === '正则表达式' && words['单元侧试'] === '单元测试')
  return words
}

// Restrict the catalogue to technical phrases. An isolated IP, Go, Mac or AI
// has insufficient context. Prefer the established spelling for shared names.
const prefixes = new Set(`AI IP ID Git SSH CPU Android HTTP SQL UI IDE GPU Mac API JSON TypeScript Node Windows SDK
  Web Linux Java VPN macOS Docker Python DNS BIOS NFC SSD USB HTML HTTPS MAC IT Win GUI PC iOS UX Bluetooth V8 HDMI
  RGB PNG RAM ROM PDF URL XML CSS GitHub UEFI PIN OTP SVG AVL NoSQL DDoS FTP JPEG GIF IoT LAN WAN TCP UDP HDD ASCII
  HDR VGA APK ARM CLI VM OCR SVN Chromium Chrome LoongArch`.split(/\s+/))
const keyboard = /^(?:Alt|Tab|CapsLock|Home|Space|End|Shift|Ctrl|Option|Enter|Return|Backspace|Delete|Control|Cmd|Command|Esc|Fn|Eject)键$/u
const exceptions = new Set(['C语言', 'Go语言', 'C盘', 'U盘', 'B站'])
const excluded = new Set(['AI垃圾', 'AI短剧', 'HTML代码'])

export function mixedName(name: unknown) {
  if (typeof name !== 'string' || excluded.has(name)) return false
  const prefix = /^([A-Za-z][A-Za-z0-9]{1,19})\p{Script=Han}{1,8}$/u.exec(name)?.[1]
  return (prefix !== undefined && prefixes.has(prefix)) || keyboard.test(name) || exceptions.has(name)
}

export function mixedNames(text: string) {
  const rows = text.split(/\r?\n/u)
  const start = rows.indexOf('...')
  check(start > 0 && start <= 40 && rows.slice(0, start).includes('name: mixed'))
  const names = new Set<string>()
  for (const row of rows.slice(start + 1)) {
    if (!row || row.startsWith('#')) continue
    const [name, code, extra] = row.split('\t')
    check(name && code && extra === undefined)
    if (mixedName(name)) names.add(name)
  }
  return [...names]
}

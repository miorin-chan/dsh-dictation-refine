import assert from 'node:assert/strict'
import { test } from 'node:test'
import { changeGlossaryRule, glossaryPage, glossaryRows } from '../lib/glossary-panel.js'
import { bundledGlossary, prepareSource } from '../lib/glossary-source.js'
import { mergeTerms } from '../lib/glossary.js'
import { glossaryLabels } from '../lib/glossary-labels.js'
import { readGlossaryResponse } from '../lib/glossary-client.js'

test('all eight locales include each glossary label and preserve its placeholders', () => {
  const templates = (labels: Record<string, string>) => Object.fromEntries(
    Object.entries(labels).map(([key, value]) => {
      assert.ok(value.trim(), key)
      return [key, (value.match(/\{\w+\}/g) ?? []).sort()]
    }),
  )
  assert.deepEqual(Object.keys(glossaryLabels).sort(), ['de', 'en', 'es', 'fr', 'ja', 'pt', 'ru', 'zh'])
  const expected = templates(glossaryLabels.en)
  for (const [locale, labels] of Object.entries(glossaryLabels)) {
    assert.deepEqual(templates(labels), expected, locale)
  }
})

test('the client accepts the response for each action and rejects malformed layers before use', async () => {
  const version = { workspaceId: null, version: 'v1' }
  const inherited = [{ from: 'ai模型', to: 'AI模型', source: 'base', mixed: true }]
  const resolved = { ...version, rules: inherited }
  const view = {
    ...version, rules: [{ from: 'ai模型', to: null }], inherited,
    workspaces: [{ id: 'w1', title: 'Work', path: '/work' }],
    base: { name: 'Base', enabled: true, count: 1, updatedAt: '2026-01-01T00:00:00Z' },
  }
  assert.deepEqual(await readGlossaryResponse('check', Response.json(version)), version)
  assert.deepEqual(await readGlossaryResponse('resolve', Response.json(resolved)), resolved)
  for (const action of ['list', 'save', 'base', 'update'] as const) {
    assert.deepEqual(await readGlossaryResponse(action, Response.json(view)), view)
  }
  await assert.rejects(readGlossaryResponse('check', Response.json({ version: 'v1' })), /unavailable/)
  await assert.rejects(readGlossaryResponse('resolve', Response.json(view)), /unavailable/)
  for (const invalid of [
    { rules: [{ from: 'ai模型', to: false }] }, { inherited: [{ ...inherited[0], source: 'unknown' }] },
    { workspaces: [{ id: 'w1' }] }, { base: { ...view.base, enabled: 'yes' } },
  ]) {
    await assert.rejects(readGlossaryResponse('list', Response.json({ ...view, ...invalid })), /unavailable/)
  }
})

test('the client maps permission, conflict and unavailable responses to the panel errors', async () => {
  await assert.rejects(readGlossaryResponse('list', new Response(null, { status: 403 })), { code: 'denied' })
  await assert.rejects(readGlossaryResponse('save', Response.json({ error: 'changed' }, { status: 409 })), { code: 'changed' })
  await assert.rejects(readGlossaryResponse('update', new Response(null, { status: 503 })), { code: 'unavailable' })
})

test('the manager finds compact dictionary rows from the exact spaced draft wording', () => {
  const base = prepareSource(bundledGlossary()).rules
  const inherited = mergeTerms(base, [], [])
  const rows = glossaryRows({ inherited, rules: [{ from: 'ai模型', to: null }] })
  for (const { from, mixed } of inherited) {
    if (!mixed) continue
    const query = from.replace(/^([a-z0-9]+)/, '$1　 ')
    assert.ok(glossaryPage(rows, query, 0).items.some(([key]) => key === from), query)
  }
  assert.equal(glossaryPage(rows, 'AI 模型', 0).items[0][1].own?.to, null)
  assert.equal(glossaryPage(rows, 'C 加加', 0).items[0][1].parent?.to, 'C++')
})

test('personal entries appear before inherited entries and retain the value that restore will expose', () => {
  const inherited = [
    { from: 'github', to: 'GitHub', source: 'base' },
    { from: 'Deep Seek', to: 'DeepSeek', source: 'global' },
    { from: 'ios', to: null, source: 'global' },
    { from: '绘画', to: '会话', source: 'global' },
  ] as const
  const rules = [{ from: 'Session', to: 'Session' }, { from: 'DEEP  SEEK', to: null }, { from: 'IOS', to: 'IOS' }]
  const rows = glossaryRows({ rules, inherited })
  assert.deepEqual([...rows.keys()], ['session', 'deep seek', 'ios', '绘画', 'github'])
  assert.deepEqual(rows.get('deep seek'), { own: rules[1], parent: inherited[1] })
  assert.deepEqual(rows.get('ios'), { own: rules[2], parent: inherited[2] })
  const restored = changeGlossaryRule(rules, 'ios', null)
  assert.deepEqual(glossaryRows({ rules: restored, inherited }).get('ios'), { parent: inherited[2] })
  assert.equal(rules.length, 3)
})

test('cross-layer alias cycles are marked inactive until either rule changes', () => {
  const inherited = [{ from: '甲', to: '乙', source: 'global' }] as const
  const rows = glossaryRows({ rules: [{ from: '乙', to: '甲' }], inherited })
  assert.ok(rows.get('甲')?.inactive && rows.get('乙')?.inactive)
  assert.deepEqual(glossaryRows({ rules: [], inherited }).get('甲'), { parent: inherited[0] })
})

test('an empty alias uses the preferred spelling and editing replaces only the selected local rule', () => {
  const added = changeGlossaryRule([], undefined, { from: '  ', to: ' GitHub ' })
  assert.deepEqual(added, [{ from: 'GitHub', to: 'GitHub' }])
  const alias = { from: 'Git Hub', to: 'GitHub' }
  const both = changeGlossaryRule(added, undefined, alias)
  assert.deepEqual(both, [alias, ...added])
  const edited = changeGlossaryRule(both, 'git hub', { from: '吉特哈布', to: 'GitHub' })
  assert.deepEqual(edited, [{ from: '吉特哈布', to: 'GitHub' }, ...added])
  assert.deepEqual(changeGlossaryRule(edited, '吉特哈布', null), added)
  const muted = changeGlossaryRule(added, 'ios', { from: 'ios', to: null })
  assert.deepEqual(changeGlossaryRule(muted, 'ios', null), added)
})

test('duplicate, cyclic and empty changes preserve the loaded personal layer', () => {
  const rules = [{ from: 'Git Hub', to: 'GitHub' }, { from: 'VS Code', to: 'VS Code' }]
  const original = structuredClone(rules)
  assert.throws(() => changeGlossaryRule(rules, undefined, { from: '', to: 'vs CODE' }), { code: 'duplicate' })
  assert.throws(() => changeGlossaryRule(rules, 'git hub', { from: 'VS　Code', to: 'VS' }), { code: 'duplicate' })
  assert.throws(() => changeGlossaryRule(rules, undefined, { from: 'GitHub', to: 'Git Hub' }), { code: 'cycle' })
  assert.throws(() => changeGlossaryRule(rules, 'vs code', { from: 'VS', to: ' ' }), { code: 'invalid' })
  assert.deepEqual(rules, original)
})

test('search covers aliases, preferred spellings and overridden values before bounding the page', () => {
  const inherited = Array.from({ length: 101 }, (_, i) => ({ from: `Tool ${i}`, to: `Product${i}`, source: 'base' as const }))
  const rows = glossaryRows({ rules: [{ from: 'Tool 99', to: 'Custom' }], inherited })
  assert.equal(glossaryPage(rows, '', 0).items.length, 25)
  const last = glossaryPage(rows, 'TOOL', 99)
  assert.deepEqual([last.count, last.index, last.start, last.items.length], [101, 4, 100, 1])
  for (const query of ['  tool   99 ', 'product99', 'CUSTOM']) {
    const result = glossaryPage(rows, query, 4)
    assert.deepEqual([result.count, result.index, result.items[0][0]], [1, 0, 'tool 99'])
  }
  assert.deepEqual(glossaryPage(rows, 'no match', 2).items, [])
})

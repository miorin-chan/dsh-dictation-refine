/**
 * Drive the settings page in a disposable DSH Web profile: consent, step editing, typed fields and narrow widths.
 *
 *   node scripts/verify-settings.mts [--dark] [--shots <dir>]
 *
 * Build this plugin first. The mock provider is only listed and chosen, so no text is sent anywhere.
 */
import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { openPackage } from '../../../packages/dsh-plugin-shots/dist/index.js'
import { runDisposableWebProfile } from '../../../tools/dsh-web-drive/lib/harness.mts'
import { byText, dismissWelcomeNotice, sleep } from '../../../tools/dsh-web-drive/lib/page.mts'
import type { Preferences } from '../src/lib/preferences.ts'

const scheme = process.argv.includes('--dark') ? 'dark' : 'light'
const shots = process.argv.includes('--shots') ? resolve(process.argv[process.argv.indexOf('--shots') + 1]) : undefined
if (shots) await mkdir(shots, { recursive: true })
await runDisposableWebProfile({
  prefix: 'dictation-settings-',
  plugins: [resolve(import.meta.dirname, '..')],
  prebuilt: true,
  workspaceName: 'Project',
  theme: scheme,
  locale: 'zh',
  environment: { model: { reply: 'ok' } },
}, async ({ page }) => {
  const size = async (width: number, height = 1500) => {
    await page.session.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1.5, mobile: false })
    await sleep(600)
  }
  const shot = async (name: string) => { if (shots) await page.shot(join(shots, `${scheme}-${name}.png`)) }
  const inPage = (selector: string) => `document.querySelector(${JSON.stringify(`.dr-settings ${selector}`)})`
  const labelled = (label: string) =>
    `[...document.querySelectorAll('button')].find(b => (b.getAttribute('aria-label') ?? '').startsWith(${JSON.stringify(label)}))`
  const mockItem = `[...document.querySelectorAll('[role=menu] [role^=menuitem]')].find(e => /mock|fixture/i.test(e.textContent))`
  const dialog = `document.querySelector('[role=dialog]')`
  const click = async (finder: string) => {
    await page.waitFor(`Boolean(${finder})`, 8000)
    await page.eval(`(${finder}).scrollIntoView({ block: 'nearest', behavior: 'instant' })`)
    const hit = await page.click(finder)
    assert.equal(typeof hit, 'object', `${hit}: ${finder}`)
    await sleep(400)
  }
  const saved = () => page.eval(`fetch('/api/dictation-refine/plan').then(r => r.json()).then(p => p.preferences)`) as Promise<Preferences>
  const steps = async () => (await saved()).pipeline.nodes.map(node => node.morphismId)
  const posts = () => page.eval('window.settingsPosts')
  const select = (field: string) => page.eval(`(${field}.focus(), ${field}.select())`)
  const type = (text: string) => page.session.send('Input.insertText', { text })
  try {
    await size(1440)
    await dismissWelcomeNotice(page)
    await openPackage(page, '@miorin/dsh-dictation-refine', 'zh')
    await page.waitFor(`Boolean(${inPage('[role=tablist]')})`, 15000)
    await page.eval(`(()=>{
      const request = window.fetch
      window.settingsPosts = 0
      window.fetch = (input, init) => {
        if (init?.method === 'POST' && String(input).includes('dictation-refine/settings')) window.settingsPosts++
        return request(input, init)
      }
    })()`)
    await shot('raw')

    // Speech post-processing switches save immediately even in Original mode, without consent.
    assert.equal(await page.eval(`Boolean(document.querySelector('.dr-settings button[aria-label="智能句末标点省略 · 规则说明"]'))`), true)
    const smartOmit = `document.querySelector('.dr-settings [role=switch][aria-label="智能句末标点省略"]')`
    await click(smartOmit)
    assert.equal((await saved()).smartOmitPeriod, true)
    await click(byText('按句换行', '.dr-settings [role=tab]'))
    assert.equal((await saved()).sentenceSeparator, 'newline')
    await click(smartOmit)
    await click(byText('同行连续', '.dr-settings [role=tab]'))
    assert.equal((await saved()).smartOmitPeriod, false)
    assert.equal((await saved()).sentenceSeparator, 'inline')
    const startPosts = await posts() as number

    // Turning the model on saves nothing until the user has chosen a target and agreed.
    await click(byText('手动', '.dr-settings [role=tab]'))
    await shot('pending')
    await click(labelled('DSH 服务商'))
    await shot('provider-menu')
    await click(mockItem)
    await click(`${labelled('模型 ·')}?.disabled === false && ${labelled('模型 ·')}`)
    await click(mockItem)
    await shot('consent')
    assert.equal(await posts(), startPosts)
    await click(byText('同意并启用', '[role=dialog] button'))
    assert.equal((await saved()).mode, 'manual')
    const corrections = inPage('[role=switch][aria-label="个人听写纠错"]')
    assert.equal(await page.eval(`${corrections}.getAttribute("aria-checked")`), 'true')
    for (const enabled of [false, true]) {
      await click(corrections)
      assert.equal((await saved()).dictationCorrections, enabled)
    }

    // Add another step while the original provider remains selected. An incomplete step is a draft.
    const add = async (label: string) => {
      await click(inPage('.tm-pipeline-add button'))
      await click(byText(label, '[role=menuitem]'))
    }
    const before = await saved()
    await add('模型润色')
    const second = '.tm-node-card:last-child'
    await click(byText('本地模型', `.dr-settings ${second} [role=tab]`))
    assert.deepEqual(await saved(), before)
    const manage = byText('管理模型', '.dr-settings button')
    if (await page.eval(`Boolean(${manage})`)) {
      await click(manage)
      const itn = '[data-dr-local-model="light-whisper-itn-r2"]'
      await page.waitFor(`Boolean(document.querySelector('${itn}'))`)
      assert.match(String(await page.eval(`document.querySelector('${itn}').textContent`)), /Light Whisper ITN r2.*639\.4 MB/)
      await shot('local-models')
      await click(byText('返回选择型号', '[role=dialog] button'))
      assert.deepEqual(await saved(), before)
    }
    await click(byText('DSH 模型', `.dr-settings ${second} [role=tab]`))
    await click(inPage(`${second} [aria-label^="DSH 服务商"]`))
    await click(mockItem)
    await click(inPage(`${second} [aria-label^="模型 ·"]:not(:disabled)`))
    await click(mockItem)
    assert.deepEqual(await saved(), before)
    await click(byText('同意并启用', '[role=dialog] button'))
    await click(inPage(`${second} [aria-label="按短句分段处理"]`))
    const repeated = (await saved()).pipeline.nodes
    assert.equal(repeated.length, 4)
    assert.notEqual(repeated[2].id, repeated[3].id)
    assert.deepEqual(repeated[2], before.pipeline.nodes[2])
    assert.deepEqual(repeated[3].config, { ...repeated[2].config, chunkModel: true })
    await click(inPage(`${second} .tm-node-toggle`))
    await shot('repeat')
    const removeLast = async () => {
      await click(inPage(`${second} .dr-more`))
      await click(byText('移除', '[role=menuitem]'))
    }
    await removeLast()
    await add('单字母缩写合并')
    await add('中文数字转写')
    assert.deepEqual(await steps(), ['spaced-acronyms', 'chinese-numerals', 'llm-polish', 'spaced-acronyms', 'chinese-numerals'])
    await removeLast()
    await removeLast()
    assert.deepEqual(await saved(), before)

    // Toggling model chunking, typed wait field, and moving a pure rewrite step.
    const chunkModel = `document.querySelector('.dr-settings [role=switch][aria-label="按短句分段处理"]')`
    await click(chunkModel)
    assert.equal((await saved()).pipeline.nodes[2].config.chunkModel, true)
    await shot('steps')
    const wait = inPage('input[id$="-time"]')
    await select(wait)
    await type('99')
    await page.key('Tab')
    await sleep(500)
    assert.equal((await saved()).timeoutMs, 15000)
    const grip = (id: string) => inPage(`[data-morphism-id="${id}"] .dr-grip`)
    const model = grip('llm-polish')
    const track = inPage('.tm-pipeline-track')
    await page.eval(`${track}.scrollIntoView({ block: 'center', behavior: 'instant' })`)
    assert.equal(await page.eval(`getComputedStyle(${model}).cursor`), 'grab')
    const drag = async (to: string, outcome: 'save' | 'cancel' | 'return' = 'save') => {
      const start = await page.center(model)
      const end = await page.center(grip(to))
      assert.ok(start && end)
      const count = await posts() as number
      await page.session.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...start })
      await page.session.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...start, button: 'left', buttons: 1, clickCount: 1 })
      for (let i = 1; i <= 8; i++) {
        await page.session.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: start.x, y: start.y + (end.y - start.y) * i / 8, button: 'left', buttons: 1 })
      }
      await page.waitFor(`Boolean(${inPage('[data-dragging]')})`, 1500)
      assert.equal(await posts(), count)
      if (outcome === 'cancel') await page.key('Escape')
      else if (outcome === 'return') {
        await page.session.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...start, button: 'left', buttons: 1 })
      } else {
        await sleep(180)
        if (shots) {
          const clip = await page.eval(`(() => {
            const { x, y, width, height } = ${track}.getBoundingClientRect()
            return { x: x - 16, y: y - 62, width: width + 32, height: height + 78, scale: 1 }
          })()`) as { x: number; y: number; width: number; height: number; scale: number }
          await page.shot(join(shots, `${scheme}-drag-to-${to}.png`), clip)
        }
      }
      const release = outcome === 'return' ? start : end
      await page.session.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...release, button: 'left', clickCount: 1 })
      await page.waitFor(`!${inPage('[data-dragging]')} && !document.querySelector('.dr-settings[aria-busy="true"]')`)
      assert.equal(await posts(), count + (outcome === 'save' ? 1 : 0))
    }
    const beforeDrag = await saved()
    await click(inPage('.tm-node-toggle'))
    await drag('spaced-acronyms', 'cancel')
    await drag('spaced-acronyms', 'return')
    assert.deepEqual(await saved(), beforeDrag)
    await drag('spaced-acronyms')
    assert.deepEqual(await steps(), ['llm-polish', 'spaced-acronyms', 'chinese-numerals'])
    await drag('chinese-numerals')
    assert.deepEqual(await steps(), ['spaced-acronyms', 'chinese-numerals', 'llm-polish'])
    await page.eval(`${model}.focus()`)
    await page.key('ArrowUp')
    await sleep(300)
    assert.deepEqual(await steps(), ['spaced-acronyms', 'llm-polish', 'chinese-numerals'])
    assert.equal(await page.eval(`document.activeElement === ${model}`), true)
    await page.key('ArrowDown')
    await sleep(300)
    assert.equal(await page.eval(`document.activeElement === ${model}`), true)
    assert.deepEqual(await steps(), ['spaced-acronyms', 'chinese-numerals', 'llm-polish'])
    await click(labelled('更多操作: 模型润色'))
    assert.deepEqual(await page.eval(`[...document.querySelectorAll('[role=menuitem]')].map(item => item.textContent.trim())`), ['移除'])
    await page.key('Escape')
    await click(inPage('.tm-node-toggle'))

    // Sending more, or sending by itself, asks again. Cancelling returns to what was saved.
    const terms = `document.querySelector('.dr-settings [role=switch][aria-label="参考个人术语"]')`
    await click(terms)
    assert.equal(await page.eval(`${dialog}.textContent.includes('没提到这些词')`), true)
    await shot('consent-terms')
    await click(byText('同意并启用', '[role=dialog] button'))
    assert.equal((await saved()).pipeline.nodes[2].config.terms, true)
    await click(byText('自动', '.dr-settings [role=tab]'))
    await shot('consent-auto')
    await click(byText('取消', '[role=dialog] button'))
    assert.equal((await saved()).mode, 'manual')
    assert.equal(await page.eval(`(${byText('手动', '.dr-settings [role=tab]')})?.getAttribute('aria-selected')`), 'true')

    for (const width of [1000, 760, 390]) {
      await size(width, 1700)
      assert.deepEqual(await page.eval(`[...document.querySelectorAll('.dr-settings, .dr-settings *')]
        .filter(e => e.getBoundingClientRect().right > document.querySelector('.dr-settings').getBoundingClientRect().right + 1)
        .map(e => e.className)`), [], `content fits at ${width}`)
      await shot(`width-${width}`)
    }
    await click(inPage('.tm-node-toggle'))
    await size(390, 844)
    await page.session.send('Emulation.setTouchEmulationEnabled', { enabled: true })
    await page.eval(`${track}.scrollIntoView({ block: 'center', behavior: 'instant' })`)
    const start = await page.center(model)
    const end = await page.center(grip('spaced-acronyms'))
    assert.ok(start && end)
    const count = await posts() as number
    for (const type of ['touchCancel', 'touchEnd']) {
      await page.session.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [start] })
      await page.session.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [end] })
      await page.waitFor(`Boolean(${inPage('[data-dragging]')})`, 1500)
      await page.session.send('Input.dispatchTouchEvent', { type, touchPoints: [] })
      await page.waitFor(`!${inPage('[data-dragging]')} && !document.querySelector('.dr-settings[aria-busy="true"]')`)
      assert.equal(await posts(), count + (type === 'touchCancel' ? 0 : 1))
    }
    assert.deepEqual(await steps(), ['llm-polish', 'spaced-acronyms', 'chinese-numerals'])
    assert.deepEqual(page.errors().exceptions, [])
    await shot('touch')
    console.log(scheme, 'settings page passed')
  } catch (error) {
    await shot('failure')
    throw error
  }
})

/**
 * Drive the settings page in a disposable DSH Web profile: consent, step editing, typed fields and narrow widths.
 *
 *   node scripts/verify-settings.mts [--dark] [--shots <dir>]
 *
 * Build this plugin first. The mock provider is only listed and chosen, so no text is sent anywhere.
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { openPackage, withEnvironment } from '../../../packages/dsh-plugin-shots/dist/index.js'
import { byText, open, sleep } from '../../../tools/dsh-web-drive/lib/page.mts'
import type { Preferences } from '../src/lib/preferences.ts'

const root = resolve(import.meta.dirname, '../../..')
const prefix = 'dictation-settings-'
const parent = await realpath(tmpdir())
const temp = await mkdtemp(join(parent, prefix))
const home = join(temp, 'home'), workspace = join(temp, 'Project')
const scheme = process.argv.includes('--dark') ? 'dark' : 'light'
const shots = process.argv.includes('--shots') ? resolve(process.argv[process.argv.indexOf('--shots') + 1]) : undefined
delete process.env.DSH_PROFILE_DIR
try {
  for (const directory of [workspace, ...shots ? [shots] : []]) await mkdir(directory, { recursive: true })
  execFileSync(process.execPath, [join(root, 'tools/dsh-web-dev.mts'), 'prepare', '--workspace', workspace, '--home', home,
    '--prebuilt-plugin', resolve(import.meta.dirname, '..')], { timeout: 60000 })
  await withEnvironment({ home, workspace }, { model: { reply: 'ok' } }, scheme, 'zh', async url => {
    const page = await open(url, { scheme })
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
      const hit = await page.click(finder)
      assert.equal(typeof hit, 'object', `${hit}: ${finder}`)
      await sleep(400)
    }
    const saved = () => page.eval(`fetch('/api/dictation-refine/plan').then(r => r.json()).then(p => p.preferences)`) as Promise<Preferences>
    const steps = async () => (await saved()).pipeline?.nodes.map(node => node.morphismId)
    const posts = () => page.eval('window.settingsPosts')
    const select = (field: string) => page.eval(`(${field}.focus(), ${field}.select())`)
    const type = (text: string) => page.session.send('Input.insertText', { text })
    try {
      await sleep(3000)
      await size(1440)
      const proceed = byText('继续', '[role="dialog"] button')
      if (await page.eval(`Boolean(${proceed})`)) await page.click(proceed)
      await sleep(500)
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

      // Toggling model chunking, typed wait field, and moving a pure rewrite step.
      const chunkModel = `document.querySelector('.dr-settings [role=switch][aria-label="按短句分段处理"]')`
      await click(chunkModel)
      assert.equal((await saved()).chunkModel, true)
      await shot('steps')
      const wait = inPage('input[id$="-time"]')
      await select(wait)
      await type('99')
      await page.key('Tab')
      await sleep(500)
      assert.equal((await saved()).timeoutMs, 15000)
      await click(labelled('更多操作: 模型润色'))
      await shot('more-menu')
      await click(byText('上移', '[role=menuitem]'))
      assert.deepEqual(await steps(), ['llm-polish', 'spaced-acronyms'])

      // Sending more, or sending by itself, asks again. Cancelling returns to what was saved.
      const terms = `document.querySelector('.dr-settings [role=switch][aria-label="参考个人术语"]')`
      await click(terms)
      assert.equal(await page.eval(`${dialog}.textContent.includes('没提到这些词')`), true)
      await shot('consent-terms')
      await click(byText('同意并启用', '[role=dialog] button'))
      assert.equal((await saved()).terms, true)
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
      console.log(scheme, 'settings page passed')
    } catch (error) {
      await shot('failure')
      throw error
    } finally {
      const errors = page.errors()
      await page.close()
      assert.deepEqual(errors, { consoleErrors: [], exceptions: [], logErrors: [] })
    }
  })
} finally {
  assert.equal(dirname(temp), parent)
  assert.ok(basename(temp).startsWith(prefix))
  await rm(temp, { recursive: true, force: true })
}

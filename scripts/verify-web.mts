/**
 * Drive the native composer in a disposable DSH Web profile: refine a dictation, preview and
 * switch single edits in place, then refine typed text from a selection.
 *
 *   node scripts/verify-web.mts [--dark] [--shots <dir>]
 *
 * Build this plugin first. The recognizer and model return fixed text and the microphone is an
 * oscillator inside the headless browser, so no audio device or network service is used.
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { withEnvironment } from '../../../packages/dsh-plugin-shots/dist/index.js'
import { bySel, byText, open, sleep } from '../../../tools/dsh-web-drive/lib/page.mts'

const root = resolve(import.meta.dirname, '../../..')
const prefix = 'dictation-inline-'
const parent = await realpath(tmpdir())
const temp = await mkdtemp(join(parent, prefix))
const home = join(temp, 'home'), workspace = join(temp, 'Project'), speech = join(temp, 'speech')
const scheme = process.argv.includes('--dark') ? 'dark' : 'light'
const shots = process.argv.includes('--shots') ? resolve(process.argv[process.argv.indexOf('--shots') + 1]) : undefined
const spoken = '嗯，把当前绘画移到侧边栏，先别提交'
const polished = '把当前会话移到侧边栏，先别提交。'
delete process.env.DSH_PROFILE_DIR
try {
  for (const directory of [workspace, speech, ...shots ? [shots] : []]) await mkdir(directory, { recursive: true })
  await writeFile(join(speech, 'package.json'), JSON.stringify({ name: '@fixture/voice', type: 'module', version: '0.0.1',
    exports: { '.': './index.js' }, engines: { dsh: '>=0.3.0-rc.4 <0.3.1-0' }, dsh: { bundle: { patch: './cordis.patch.yml' } } }))
  await writeFile(join(speech, 'cordis.patch.yml'), `- insert:
    - id: speech-to-text
      name: '@deepseek-ai/dsh-experimental-speech-to-text'
      config:
        defaultProvider: fixture-local
        autoOrder: [fixture-local]
    - id: fixture-asr
      name: '@fixture/voice'
    - id: api-speech-to-text
      name: '@deepseek-ai/dsh-experimental-api-speech-to-text'
    - id: ui-voice-input
      name: '@deepseek-ai/dsh-experimental-client-ui-voice-input'
`)
  await writeFile(join(speech, 'index.js'), `export const inject=['speechToText']
export function apply(ctx) {
  ctx.effect(()=>ctx.speechToText.register({
    info:{id:'fixture-local',name:'Fixture',location:'host-local',languages:['auto','zh']},
    async transcribe({audio}) { return {text:${JSON.stringify(spoken)},audioSeconds:(audio.length-44)/32000,inferenceSeconds:0.01} }
  }))
}`)
  execFileSync(process.execPath, [join(root, 'tools/dsh-web-dev.mts'), 'prepare', '--workspace', workspace, '--home', home,
    '--prebuilt-plugin', speech, '--prebuilt-plugin', resolve(import.meta.dirname, '..')], { timeout: 45000 })
  await withEnvironment({ home, workspace }, { model: { reply: polished } }, scheme, 'zh', async url => {
    const page = await open(url, { scheme, viewport: { width: 1200, height: 860, deviceScaleFactor: 1 } })
    const editor = '[data-composer-input]'
    const wait = (selector: string) => page.waitFor(`Boolean(${bySel(selector)})`, 8000)
    const click = async (selector: string) => { await wait(selector); await page.click(bySel(selector)) }
    const action = (kind: string) => `[data-voice-action=${kind}]`
    const expectDraft = (text: string) => page.waitFor(`document.querySelector('${editor}').textContent === ${JSON.stringify(text)}`, 5000)
    const marks = () => page.eval(`Object.fromEntries([...CSS.highlights].filter(([k]) => k.startsWith('dictation-refine-'))
      .map(([k, v]) => [k.split('-').at(-1), [...v].map(String)]))`)
    const shot = async (name: string) => { if (shots) await page.shot(join(shots, `${scheme}-${name}.png`)) }
    const mouse = (type: string, point: object, extra: object = {}) =>
      page.session.send('Input.dispatchMouseEvent', { type, ...point, ...extra })
    /** The centre of some draft text, so clicks and drags land where a reader would aim. */
    const at = async (text: string, edge = 0.5) => {
      const point = await page.eval(`(()=>{
        const walker = document.createTreeWalker(document.querySelector('${editor}'), NodeFilter.SHOW_TEXT)
        for (let node; node = walker.nextNode();) {
          const start = node.data.indexOf(${JSON.stringify(text)})
          if (start < 0) continue
          const range = document.createRange()
          range.setStart(node, start); range.setEnd(node, start + ${text.length})
          const r = range.getBoundingClientRect()
          return { x: r.x + r.width * ${edge}, y: r.y + r.height / 2 }
        }})()`)
      assert.ok(point && typeof point === 'object', `no text ${text}`)
      return point
    }
    const press = async (text: string, clickCount = 1) => {
      const point = await at(text)
      await mouse('mouseMoved', point)
      for (let count = 1; count <= clickCount; count++) {
        await mouse('mousePressed', point, { button: 'left', buttons: 1, clickCount: count })
        await mouse('mouseReleased', point, { button: 'left', clickCount: count })
      }
      await sleep(250)
    }
    /** Lexical follows the browser selection about one frame later, sooner than a person acts. */
    const settle = () => sleep(150)
    const drag = async (from: string, to: string) => {
      const start = await at(from, 0), end = await at(to, 1)
      await mouse('mouseMoved', start)
      await mouse('mousePressed', start, { button: 'left', buttons: 1, clickCount: 1 })
      await mouse('mouseMoved', end, { button: 'left', buttons: 1 })
      await mouse('mouseReleased', end, { button: 'left', clickCount: 1 })
    }
    try {
      await wait(`${editor}[contenteditable=true][data-lexical-editor]`)
      await sleep(1200)
      const proceed = byText('继续', '[role="dialog"] button')
      if (await page.eval(`Boolean(${proceed})`)) await page.click(proceed)
      await sleep(400)
      const configure = (mode: string) => page.eval(`(async()=>{
        const plan = await (await fetch('/api/dictation-refine/plan')).json()
        return (await fetch('/api/dictation-refine/settings', { method:'POST', headers:{'content-type':'application/json'},
          body: JSON.stringify({ revision: plan.revision, consent: 'transcript', preferences: { mode: '${mode}', target: 'provider',
            provider: 'mock', model: 'mock/fixture', terms: false, timeoutMs: 7000 } }) })).status })()`)
      await page.eval(`(()=>{
        const request = window.fetch
        window.polishRequests = []
        window.fetch = (input, init) => {
          if (String(input).endsWith('/polish')) window.polishRequests.push(JSON.parse(init.body).text)
          return request(input, init)
        }
        Object.defineProperty(navigator.mediaDevices, 'getUserMedia', { value: async()=>{
          const ac = new AudioContext(), node = ac.createOscillator(), dest = ac.createMediaStreamDestination()
          await ac.resume(); node.connect(dest); node.start(); node.stop(ac.currentTime + 10)
          node.onended = () => ac.close(); return dest.stream
        } })
      })()`)

      // Original mode offers no model action for a selection.
      await page.click(bySel(editor))
      await page.session.send('Input.insertText', { text: '说明：' })
      await drag('说', '：')
      await sleep(400)
      assert.equal(await page.eval(`Boolean(${bySel(action('selection'))})`), false)
      assert.equal(await configure('manual'), 200)
      await page.click(bySel(editor))
      await page.key('End')
      await settle()

      // A dictation arrives verbatim, then every edit is marked in the refined text.
      const dictate = byText('', '[data-composer-card] button[aria-label*="语音"], [data-composer-card] button[aria-label*="录音"], [data-composer-card] button[aria-label*="听写"]')
      await page.waitFor(`Boolean(${dictate})`, 8000)
      await page.click(dictate)
      await sleep(900)
      await click('[aria-label="停止并识别"]')
      await expectDraft('说明：' + spoken)
      await click(action('refine'))
      await expectDraft('说明：' + polished)
      await wait(action('undo'))
      await sleep(200)
      assert.deepEqual(await marks(), { changed: ['会话', '。'], removed: ['把'], restored: [] })
      await shot('marked')

      // Hovering shows the old wording struck through. One click swaps it, another swaps back.
      await mouse('mouseMoved', await at('会话'))
      await page.waitFor(`document.querySelector('.dr-edit:popover-open del')?.textContent === '绘画'`, 3000)
      assert.equal(await page.eval(`getComputedStyle(document.querySelector('.dr-edit del')).textDecorationLine`), 'line-through')
      await shot('hover')
      await press('会话')
      await expectDraft('说明：' + polished.replace('会话', '绘画'))
      assert.deepEqual(await marks(), { changed: ['。'], removed: ['把'], restored: ['绘画'] })
      await page.waitFor(`document.querySelector('.dr-edit:popover-open ins')?.textContent === '会话'`, 3000)
      await shot('restored')
      await press('绘画')
      await expectDraft('说明：' + polished)
      await press('会话', 2)
      await expectDraft('说明：' + polished)
      await press('把')
      await expectDraft('说明：嗯，' + polished)
      await press('嗯，')
      await expectDraft('说明：' + polished)

      // One native undo reverts one switched word, and the marks follow it.
      await press('会话')
      await expectDraft('说明：' + polished.replace('会话', '绘画'))
      const undoKey = { key: 'z', code: 'KeyZ', windowsVirtualKeyCode: 90, modifiers: process.platform === 'darwin' ? 4 : 2 }
      await page.session.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...undoKey })
      await page.session.send('Input.dispatchKeyEvent', { type: 'keyUp', ...undoKey })
      await expectDraft('说明：' + polished)
      await sleep(200)
      assert.deepEqual(await marks(), { changed: ['会话', '。'], removed: ['把'], restored: [] })

      // Typing after the passage keeps the marks.
      await page.key('End')
      await settle()
      await page.session.send('Input.insertText', { text: '谢谢' })
      await sleep(200)
      assert.deepEqual(await marks(), { changed: ['会话', '。'], removed: ['把'], restored: [] })

      // The details window switches the same edits without moving focus out of the dialog.
      await click(action('compare'))
      await wait('[data-voice-diff]')
      await sleep(300)
      await shot('details')
      await page.click(bySel('[data-voice-edit]:nth-of-type(3)'))
      await sleep(250)
      assert.deepEqual(await page.eval(`[...document.querySelectorAll('[data-voice-edit]')].map(e => [e.innerText, e.getAttribute('aria-pressed')])`),
        [['嗯，', 'true'], ['绘画会话', 'false'], ['。', 'true']])
      assert.equal(await page.eval(`Boolean(document.activeElement.closest('[role=dialog],dialog'))`), true)
      const mixed = '说明：' + polished.replace('会话', '绘画') + '谢谢'
      await expectDraft(mixed)
      await page.key('Escape')
      await sleep(300)

      // Undo and redo keep working on the whole passage and send nothing new.
      await click(action('undo'))
      await expectDraft('说明：' + spoken + '谢谢')
      await click(action('redo'))
      await expectDraft(mixed)
      assert.deepEqual(await page.eval('window.polishRequests'), [spoken])

      // Typed text: the button follows the selection, by mouse and by keyboard.
      await page.eval(`(()=>{const el=document.querySelector('${editor}');el.focus();getSelection().selectAllChildren(el)})()`)
      await sleep(200)
      await page.session.send('Input.insertText', { text: '保留 A -> B，嗯，改这一句，保留结尾' })
      await sleep(300)
      assert.equal(await page.eval(`Boolean(${bySel('[data-voice-action]')})`), false)
      await drag('嗯，', '改这一句')
      await wait(action('selection'))
      await shot('selection')
      await press('结尾')
      await page.waitFor(`!${bySel(action('selection'))}`, 3000)
      await drag('嗯，', '改这一句')
      await click(action('selection'))
      await expectDraft(`保留 A -> B，${polished}，保留结尾`)
      assert.deepEqual(await page.eval('window.polishRequests'), [spoken, '嗯，改这一句'])
      await wait(action('undo'))
      await shot('selection-refined')
      await click(action('undo'))
      await expectDraft('保留 A -> B，嗯，改这一句，保留结尾')

      // Changing the passage by hand retires its marks.
      await click(action('redo'))
      await expectDraft(`保留 A -> B，${polished}，保留结尾`)
      await press('侧边栏')
      await page.session.send('Input.insertText', { text: '新' })
      await sleep(300)
      assert.deepEqual(await marks(), {})
      assert.equal(await page.eval(`Boolean(${bySel('[data-voice-action]')})`), false)
      console.log(scheme, 'inline edits, details window and selection passed')
    } catch (error) {
      await shot('failure')
      console.log(await page.eval(`({ draft: document.querySelector('${editor}')?.textContent, controls: [...document.querySelectorAll('[data-voice-action]')].map(e => e.dataset.voiceAction) })`))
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

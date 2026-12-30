/**
 * Drive the native composer in a disposable DSH Web profile: refine a dictation, compare and
 * switch single edits over the text itself, then refine typed text from a selection.
 *
 *   node scripts/verify-web.mts [--dark] [--shots <dir>]
 *
 * Build this plugin first. The recognizer and model return fixed text and the microphone is an
 * oscillator inside the headless browser, so no audio device or network service is used.
 */
import assert from 'node:assert/strict'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { runDisposableWebProfile } from '../../../tools/dsh-web-drive/lib/harness.mts'
import { bySel, byText, clickText, dismissWelcomeNotice, selectTextRange, sleep, textPoint } from '../../../tools/dsh-web-drive/lib/page.mts'

const scheme = process.argv.includes('--dark') ? 'dark' : 'light'
const shots = process.argv.includes('--shots') ? resolve(process.argv[process.argv.indexOf('--shots') + 1]) : undefined
const spoken = '嗯，把当前绘画移到侧边栏，先别提交'
const polished = '把当前会话移到侧边栏，先别提交。'
if (shots) await mkdir(shots, { recursive: true })
await runDisposableWebProfile({
  prefix: 'dictation-inline-',
  plugins: [resolve(import.meta.dirname, '..')],
  prebuilt: true,
  workspaceName: 'Project',
  theme: scheme,
  locale: 'zh',
  viewport: { width: 1200, height: 860, deviceScaleFactor: 2 },
  environment: { model: { reply: polished } },
  setup: async ({ temp }) => {
    const speech = join(temp, 'speech')
    await mkdir(speech, { recursive: true })
    const { engines } = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
    await writeFile(join(speech, 'package.json'), JSON.stringify({ name: '@fixture/voice', type: 'module', version: '0.0.1',
      exports: { '.': './index.js' }, engines, dsh: { bundle: { patch: './cordis.patch.yml' } } }))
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
    return [speech]
  },
}, async ({ page }) => {
  const editor = '[data-composer-input]'
  const wait = (selector: string) => page.waitFor(`Boolean(${bySel(selector)})`, 8000)
  const click = async (selector: string) => { await wait(selector); await page.click(bySel(selector)) }
  const action = (kind: string) => `[data-voice-action=${kind}]`
  const expectDraft = (text: string) => page.waitFor(`document.querySelector('${editor}').textContent === ${JSON.stringify(text)}`, 5000)
  const layer = '[data-voice-review]'
  /** Every edit in the review, and whether the review stands exactly where the text was. */
  const review = () => page.eval(`(()=>{
    const layer = document.querySelector('${layer}'), editor = document.querySelector('${editor}')
    const scroll = document.querySelector('[data-input-scroll]')
    if (!layer) return { hidden: getComputedStyle(editor).opacity === '0', minHeight: editor.style.minHeight }
    const a = layer.getBoundingClientRect(), b = editor.getBoundingClientRect()
    return { edits: [...layer.querySelectorAll('[data-voice-edit]')].map(e => [e.textContent, e.getAttribute('aria-pressed')]),
      covers: ['left', 'top', 'width', 'height'].every(k => Math.abs(a[k] - b[k]) < 0.5) && getComputedStyle(editor).opacity === '0'
        && scroll.offsetHeight === scroll.clientHeight && layer.offsetHeight === layer.clientHeight } })()`)
  const closed = { hidden: false, minHeight: '' }
  const reviewed = (...edits: [string, boolean][]) => ({ edits: edits.map(([text, on]) => [text, String(on)]), covers: true })
  const swap = (text: string) => press(text, layer)
  const shot = async (name: string) => { if (shots) await page.shot(join(shots, `${scheme}-${name}.png`)) }
  const mouse = (type: string, point: object, extra: object = {}) =>
    page.session.send('Input.dispatchMouseEvent', { type, ...point, ...extra })
  /** The centre of some draft text, so clicks and drags land where a reader would aim. */
  const at = (text: string, edge = 0.5, box = editor) => textPoint(page, text, { selector: box, edge })
  const press = (text: string, box = editor) => clickText(page, text, { selector: box })
  /** Lexical follows the browser selection about one frame later, sooner than a person acts. */
  const settle = () => sleep(150)
  const drag = (from: string, to: string) => selectTextRange(page, from, to, { selector: editor })
  try {
    await dismissWelcomeNotice(page, { readySelector: `${editor}[contenteditable=true][data-lexical-editor]`, settleMs: 1200 })
    await wait(`${editor}[contenteditable=true][data-lexical-editor]`)
    const configure = () => page.eval(`(async()=>{
      const { revision, preferences } = await (await fetch('/api/dictation-refine/plan')).json()
      const step = preferences.pipeline.nodes.find(node => node.morphismId === 'llm-polish')
      Object.assign(step.config, { target: 'provider', provider: 'mock', model: 'mock/fixture' })
      return (await fetch('/api/dictation-refine/settings', { method:'POST', headers:{'content-type':'application/json'},
        body: JSON.stringify({ revision, consent: 'transcript', preferences: { ...preferences, mode: 'manual', timeoutMs: 7000 } }) })).status })()`)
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
    assert.equal(await configure(), 200)
    await page.click(bySel(editor))
    await page.key('End')
    await settle()

    // A dictation arrives verbatim. Refining it shows every edit where the text stands.
    const dictate = byText('', '[data-composer-card] button:not([data-voice-action])[aria-label*="语音"], [data-composer-card] button:not([data-voice-action])[aria-label*="录音"], [data-composer-card] button:not([data-voice-action])[aria-label*="听写"]')
    const centerX = (expr: string) => page.eval(`(()=>{ const r = (${expr}).getBoundingClientRect(); return r.left + r.width / 2 })()`) as Promise<number>
    await page.waitFor(`Boolean(${dictate})`, 8000)
    const micBefore = await centerX(dictate)
    await page.click(dictate)
    await wait('[aria-label="停止并识别"]')
    const stopDuring = await centerX(bySel('[aria-label="停止并识别"]'))
    assert.ok(Math.abs(stopDuring - micBefore) <= 3, `stop drifted from mic: ${stopDuring} vs ${micBefore}`)
    await sleep(900)
    await click('[aria-label="停止并识别"]')
    await expectDraft('说明：' + spoken)
    await wait(action('refine'))
    // Refine sits to the left of the mic so start/stop stay anchored at the same coordinate.
    const micAfter = await centerX(dictate)
    assert.ok(Math.abs(micAfter - micBefore) < 0.5, `mic drifted after refine appeared: ${micAfter} vs ${micBefore}`)
    assert.equal(await page.eval(`(${bySel(action('refine'))}).getBoundingClientRect().right <= (${dictate}).getBoundingClientRect().left`), true)
    // Cancelling a follow-up recording keeps the prior refine action intact.
    await page.click(dictate)
    await wait('[aria-label="停止并识别"]')
    assert.ok(Math.abs(await centerX(bySel('[aria-label="停止并识别"]')) - micBefore) <= 3)
    await click('[aria-label="取消"]')
    await wait(action('refine'))
    await shot('dictated')
    const height = () => page.eval(`document.querySelector('[data-composer-card]').getBoundingClientRect().height`)
    const resting = await height()
    await click(action('refine'))
    await expectDraft('说明：' + polished)
    await wait(layer)
    await sleep(200)
    assert.ok(Math.abs(await centerX(dictate) - micBefore) < 0.5, 'mic stays anchored while comparison is open')
    const refined = reviewed(['嗯，', true], ['会话', true], ['。', true])
    assert.deepEqual(await review(), refined)
    assert.deepEqual(await at('说明', 0, layer), await at('说明', 0))
    assert.equal(await height(), resting)
    // Fractional Retina widths (as from calc(column * 0.64)) must not spawn a horizontal scrollbar on the scrollport.
    await page.eval(`const c = document.querySelector('[data-composer-card]'); c.style.width = (Math.floor(c.getBoundingClientRect().width) + 0.5) + 'px'`)
    await sleep(100)
    assert.deepEqual(await review(), refined)
    assert.equal(await height(), resting)
    await page.eval(`document.querySelector('[data-composer-card]').style.width = ''`)
    await sleep(100)
    await shot('review')

    // Hovering shows the old wording struck through. One click swaps it, another swaps back.
    const card = `[...document.querySelectorAll('${layer} [popover]:popover-open')].map(e => [e.textContent, getComputedStyle(e.firstElementChild).textDecorationLine])`
    await mouse('mouseMoved', await at('会话', 0.5, layer))
    await sleep(200)
    assert.deepEqual(await page.eval(card), [['绘画', 'line-through']])
    await shot('hover')
    await swap('会话')
    await expectDraft('说明：' + polished.replace('会话', '绘画'))
    assert.deepEqual(await review(), reviewed(['嗯，', true], ['绘画', false], ['。', true]))
    assert.deepEqual(await page.eval(card), [['会话', 'none']])
    await shot('restored')
    await swap('绘画')
    await swap('嗯，')
    await expectDraft('说明：嗯，' + polished)
    await swap('嗯，')
    await swap('。')
    await expectDraft('说明：' + polished.slice(0, -1))
    assert.deepEqual(await review(), reviewed(['嗯，', true], ['会话', true], ['。', false]))
    await shot('rejected')
    await swap('。')
    await expectDraft('说明：' + polished)

    // The keyboard still belongs to the composer: its own undo reverts one switched word.
    await swap('会话')
    const undoKey = { key: 'z', code: 'KeyZ', windowsVirtualKeyCode: 90, modifiers: process.platform === 'darwin' ? 4 : 2 }
    await page.session.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...undoKey })
    await page.session.send('Input.dispatchKeyEvent', { type: 'keyUp', ...undoKey })
    await expectDraft('说明：' + polished)
    await sleep(200)
    assert.deepEqual(await review(), refined)

    // The whole passage switches from the toolbar, only while the comparison is open.
    await click(action('undo'))
    await expectDraft('说明：' + spoken)
    await shot('original')
    await click(action('redo'))
    await expectDraft('说明：' + polished)
    await click(action('done'))
    await sleep(200)
    assert.deepEqual(await review(), closed)
    assert.deepEqual(await page.eval(`[...document.querySelectorAll('[data-voice-action]')].map(e => e.dataset.voiceAction)`), ['compare'])
    await shot('done')
    // The covered text cannot take a caret, so it reads as a button: one click accepts it, the next one places the caret.
    await click(action('compare'))
    await wait(layer)
    assert.equal(await page.eval(`getComputedStyle(document.querySelector('${layer}')).cursor`), 'pointer')
    // Pointing at it lights the passage and the check button together, and pressing lights both further.
    const lit = () => page.eval(`(()=>{
      const text = document.querySelector('[data-voice-aim]'), button = ${bySel(action('done'))}
      return { aim: text?.dataset.voiceAim, text: text && getComputedStyle(text).backgroundColor, button: getComputedStyle(button).backgroundColor } })()`) as Promise<Record<string, string | undefined>>
    const spot = await at('侧边栏', 0.5, layer)
    await mouse('mouseMoved', await at('会话', 0.5, layer))
    await sleep(200)
    const idle = await lit()
    assert.equal(idle.aim, undefined, 'a single edit does not announce the whole passage')
    await mouse('mouseMoved', spot)
    await sleep(200)
    const over = await lit()
    assert.equal(over.aim, 'over')
    await shot('aim-over')
    await mouse('mousePressed', spot, { button: 'left', buttons: 1, clickCount: 1 })
    await sleep(200)
    const down = await lit()
    assert.equal(down.aim, 'down')
    assert.equal(new Set([idle.button, over.button, down.button]).size, 3)
    await shot('aim-down')
    await mouse('mouseReleased', spot, { button: 'left', clickCount: 1 })
    await sleep(250)
    assert.deepEqual(await review(), closed)
    await expectDraft('说明：' + polished)
    await press('侧边栏')
    assert.deepEqual(await page.eval(`(()=>{ const s = getSelection()
      return [s.isCollapsed, document.querySelector('${editor}').contains(s.anchorNode)] })()`), [true, true])
    await click(action('compare'))
    await wait(layer)
    assert.equal((await lit()).aim, undefined, 'the highlight does not outlive the click')
    await page.key('Escape')
    await sleep(200)
    assert.deepEqual(await review(), closed)

    // Typing returns the text field and keeps the comparison available.
    await page.eval('document.activeElement.blur()')
    await click(action('compare'))
    await wait(layer)
    await settle()
    await page.session.send('Input.insertText', { text: '谢谢' })
    await expectDraft('说明：' + polished + '谢谢')
    await sleep(200)
    assert.deepEqual(await review(), closed)
    await click(action('compare'))
    await wait(layer)
    assert.deepEqual(await review(), refined)
    await click(action('done'))
    assert.deepEqual(await page.eval('window.polishRequests'), [spoken])

    // Typed text: the button follows the selection, by mouse and by keyboard.
    const replaceAll = async (text: string) => {
      await page.eval(`(()=>{const el=document.querySelector('${editor}');el.focus();getSelection().selectAllChildren(el)})()`)
      await sleep(200)
      await page.session.send('Input.insertText', { text })
      await sleep(300)
    }
    await replaceAll('保留 A -> B，嗯，把当前绘画移到侧边栏，保留结尾')
    assert.equal(await page.eval(`Boolean(${bySel('[data-voice-action]')})`), false)
    await drag('嗯，', '移到侧边栏')
    await wait(action('selection'))
    await shot('selection')
    await press('结尾')
    await page.waitFor(`!${bySel(action('selection'))}`, 3000)
    await drag('嗯，', '移到侧边栏')
    await click(action('selection'))
    await expectDraft(`保留 A -> B，${polished.slice(0, -1)}，保留结尾`)
    assert.deepEqual(await page.eval('window.polishRequests'), [spoken, '嗯，把当前绘画移到侧边栏'])
    await wait(layer)
    await shot('selection-refined')
    await click(action('undo'))
    await expectDraft('保留 A -> B，嗯，把当前绘画移到侧边栏，保留结尾')
    await click(action('redo'))
    await click(action('done'))
    // The refinement brought in a negation, so the comparison asks for a second look.
    await wait(`${action('compare')} [data-voice-warning]`)
    await shot('warning')

    // Changing the passage by hand keeps the untouched edits available for comparison.
    await press('侧边栏')
    await page.session.send('Input.insertText', { text: '新' })
    await sleep(300)
    assert.deepEqual(await page.eval(`[...document.querySelectorAll('[data-voice-action]')].map(e => e.dataset.voiceAction)`), ['compare'])

    // In a long draft the comparison wraps and scrolls with the text, and stays inside the card.
    const line = (n: number) => `第${n}行，这一行写得比较长，用来确认换行和滚动都与原来的文字一致，不会错位。`
    await replaceAll(Array.from({ length: 24 }, (_, i) => line(i + 1)).join('') + '嗯，把当前绘画移到侧边栏')
    await drag('嗯，', '移到侧边栏')
    await click(action('selection'))
    await wait(layer)
    await sleep(300)
    assert.equal((await review() as { covers?: boolean }).covers, true)
    for (const text of ['第23行', '第1行']) assert.deepEqual(await at(text, 0, layer), await at(text, 0))
    assert.equal(await page.eval(`(()=>{
      const box = document.querySelector('[data-input-scroll]').getBoundingClientRect()
      const edit = document.querySelector('${layer} [data-voice-edit]').getBoundingClientRect()
      return edit.top >= box.top - 1 && edit.bottom <= box.bottom + 1 })()`), true)
    await shot('long')

    // Enter sends the text that the comparison shows.
    await page.key('Enter')
    await expectDraft('')
    await sleep(300)
    assert.deepEqual(await review(), closed)
    // Two consecutive manual dictations merge into a single refinement request covering both.
    for (let i = 0; i < 2; i++) {
      await page.click(dictate)
      await wait('[aria-label="停止并识别"]')
      await sleep(500)
      await click('[aria-label="停止并识别"]')
      await expectDraft(spoken.repeat(i + 1))
    }
    await click(action('refine'))
    await expectDraft(polished)
    assert.equal((await page.eval('window.polishRequests.at(-1)')), spoken + spoken)
    await click(action('undo'))
    await expectDraft(spoken + spoken)
    await click(action('done'))
    await shot('sent')
    console.log(scheme, 'in-place comparison and selection passed')
  } catch (error) {
    await shot('failure')
    console.log(await page.eval(`({ draft: document.querySelector('${editor}')?.textContent, controls: [...document.querySelectorAll('[data-voice-action]')].map(e => e.dataset.voiceAction) })`))
    throw error
  }
})

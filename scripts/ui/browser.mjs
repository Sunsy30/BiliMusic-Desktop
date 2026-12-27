import assert from 'node:assert/strict'
import {join, resolve, sep} from 'node:path'
import {writeFile} from 'node:fs/promises'
import {chromium} from 'playwright'

async function serve(page, dir) {
  const root = resolve(dir) + sep
  await page.route('**/*', async route => {
    const url = new URL(route.request().url())
    const file = resolve(dir, '.' + decodeURIComponent(url.pathname))
    if (url.origin !== 'http://localhost' || !file.startsWith(root)) return route.abort()
    try {
      await route.fulfill({path: file})
    } catch {
      await route.abort()
    }
  })
}
function metrics() {
  const rect = el => {
    const {x, y, width, height} = el.getBoundingClientRect()
    return {x, y, width, height}
  }
  const root = document.documentElement
  return {
    width: innerWidth,
    height: innerHeight,
    scrollWidth: root.scrollWidth,
    theme: root.dataset.theme,
    focus: document.activeElement?.outerHTML.slice(0, 160),
    boxes: [...document.querySelectorAll('[role=dialog],[role=listbox],button,input,main,[role=searchbox],.preview')]
      .filter(el => el.getClientRects().length)
      .slice(0, 120)
      .map(el => [el.className, rect(el)])
  }
}
async function focused(locator) {
  await locator.page().waitForFunction(el => el === document.activeElement, await locator.elementHandle())
}
const button = (page, name) => page.getByRole('button', {name, exact: true})
async function controls(page) {
  const search = button(page, '搜索列表中的音乐')
  const select = page.getByRole('combobox', {name: '歌曲排序'})
  const state = await page.locator('.preview').getAttribute('data-state')
  if (['loading', 'disabled'].includes(state)) {
    if (state === 'loading') await page.getByRole('status', {name: '正在加载'}).waitFor()
    assert.ok((await select.isDisabled()) && (await search.isDisabled()))
    return
  }
  if (state === 'error') await button(page, '重试').click()
  if (state === 'selected') assert.match(await select.innerText(), /按歌名/)
  await select.click()
  const artist = page.getByRole('option', {name: '按歌手'})
  await artist.hover()
  await page.waitForFunction(
    () => {
      const row = document.querySelector('[role=option]:hover')
      if (!row) return false
      const fill = getComputedStyle(row).backgroundColor
      return fill !== 'rgba(0, 0, 0, 0)' && fill !== getComputedStyle(row.closest('[role=listbox]')).backgroundColor
    },
    undefined,
    {timeout: 1500}
  )
  assert.equal(await page.locator('[role=option][aria-selected=true] svg').count(), 1)
  assert.notEqual(await page.locator('[role=option][data-active]').evaluate(el => getComputedStyle(el).boxShadow), 'none')
  await artist.click()
  assert.match(await select.innerText(), /按歌手/)
  await search.click()
  const input = page.getByRole('searchbox')
  await focused(input)
  await input.fill('长文本・YOASOBI'.repeat(8))
  await button(page, '关闭列表搜索').click({trial: true})
  await input.press('Escape')
  await focused(search)
  if (state !== 'ready') return
  const tab = page.getByRole('tab', {name: '歌曲'})
  await tab.press('ArrowRight')
  await focused(page.getByRole('tab', {name: '歌单', selected: true}))
  await page.keyboard.press('Home')
  await focused(tab)
  const trigger = button(page, '列表操作')
  await trigger.press('Enter')
  const action = button(page, '按标题排列')
  await action.waitFor()
  await page.keyboard.press('Escape')
  await action.waitFor({state: 'detached'})
  await focused(trigger)
  await trigger.click()
  await action.click()
  assert.match(await select.innerText(), /按歌名/)
  const history = button(page, '查看最近搜索')
  await history.click()
  const dialog = page.getByRole('dialog', {name: '最近搜索'})
  await dialog.waitFor()
  await dialog.locator('.search-history-items button').last().click({trial: true})
  await page.evaluate(() => window.dispatchEvent(new Event('bilimusic-back', {cancelable: true})))
  await dialog.waitFor({state: 'detached'})
  await focused(history)
}
const windows = [
  ['floating-lyrics', 'lyrics', '.floating-lyrics-window', 800, 160],
  ['floating-unlock', 'lyrics-unlock', '.floating-unlock-window', 64, 48],
  ['tray', 'tray', '.tray-player', 360, 460]
]
async function navigation(page) {
  const rail = page.locator('.rail-button')
  const measure = () => rail.evaluate(el => [el.getBoundingClientRect().width, Number(getComputedStyle(el).opacity)])
  for (const width of [390, 320]) {
    await page.setViewportSize({width, height: 700})
    for (const reducedMotion of ['reduce', 'no-preference']) {
      await page.emulateMedia({reducedMotion})
      await rail.hover()
      const [before, opacity] = await measure()
      await page.mouse.down()
      await page.waitForFunction(() => document.querySelector('.rail-button:active') && !document.querySelector('.rail-button').getAnimations().length)
      const [pressed, feedback] = await measure()
      assert.ok(feedback < opacity)
      assert.ok(Math.abs(pressed / before - (reducedMotion === 'reduce' ? 1 : 0.97)) < 0.001)
      await page.mouse.up()
      await page.waitForFunction(() => !document.querySelector('.rail-button').getAnimations().length)
      assert.deepEqual(await measure(), [before, opacity])
    }
  }
}

async function responsiveDialog(page) {
  const trigger = button(page, '编辑搭配')
  const dialog = page.getByRole('dialog')
  const discard = button(page, '放弃修改')
  await trigger.click()
  const colors = locator =>
    locator.evaluate(el => {
      const style = getComputedStyle(el)
      return [style.color, style.borderTopColor]
    })
  const host = (await page.locator('html').getAttribute('data-theme')) === 'light' ? 'rgb(186, 67, 52)' : 'rgb(255, 115, 88)'
  const themed = await page.evaluate(() => {
    const probe = document.createElement('span')
    probe.style.color = 'var(--extension-theme-danger)'
    document.body.append(probe)
    const value = getComputedStyle(probe).color
    probe.remove()
    return value
  })
  assert.notEqual(themed, host)
  assert.deepEqual(await colors(page.locator('#storybook-root .ui-btn-danger')), [themed, themed])
  assert.deepEqual(await colors(discard), [host, host])
  await discard.focus()
  for (const width of [1180, 820, 1180]) {
    await page.setViewportSize({width, height: 820})
    await page.locator(width > 960 ? '[data-ui-panel=dialog]' : '[data-ui-panel=sheet]').waitFor()
    await page.waitForFunction(
      () => {
        const panel = document.querySelector('[role=dialog]')
        return panel && getComputedStyle(panel).opacity === '1' && getComputedStyle(panel).pointerEvents !== 'none'
      },
      undefined,
      {timeout: 1500}
    )
    await focused(discard)
    await discard.click({trial: true})
  }
  await page.keyboard.press('Escape')
  await dialog.waitFor({state: 'detached'})
  await focused(trigger)

  // The default close control is replaced at each breakpoint, unlike the action above.
  await trigger.click()
  await focused(dialog.locator('header [data-standard-dialog-close]'))
  await page.setViewportSize({width: 820, height: 1180})
  await focused(dialog.locator('.collection-sheet-handle'))
  await page.setViewportSize({width: 1180, height: 820})
  await focused(dialog.locator('header [data-standard-dialog-close]'))
  await page.keyboard.press('Escape')
  await dialog.waitFor({state: 'detached'})
  await focused(trigger)
}
function dialogScenarios() {
  return ['responsive-dialog', 'dark-dialog'].map(name => ({name, dir: 'artifacts/ui-plugin/storybook', url: 'iframe.html?id=library-tools--' + name + '&viewMode=story', target: '#storybook-root .ui-btn-danger', width: 1180, height: 820, action: responsiveDialog}))
}
async function searchLayer(page) {
  const input = page.getByRole('combobox')
  await input.focus()
  assert.notEqual(await page.locator('.topbar').evaluate(el => getComputedStyle(el).backdropFilter), 'none')
  for (const label of ['搜索历史', 'B站搜索建议']) {
    if (label === 'B站搜索建议') await input.fill('音乐')
    const list = page.getByRole('listbox', {name: label})
    await list.waitFor()
    const hit = await list.evaluate(el => {
      const a = el.getBoundingClientRect()
      const b = document.querySelector('.video-result-cover').getBoundingClientRect()
      const left = Math.max(a.left, b.left),
        right = Math.min(a.right, b.right)
      const top = Math.max(a.top, b.top),
        bottom = Math.min(a.bottom, b.bottom)
      return left < right && top < bottom && el.contains(document.elementFromPoint((left + right) / 2, (top + bottom) / 2))
    })
    assert.ok(hit, label + ' must receive clicks over the video cover')
  }
  await page.getByRole('option', {name: '音乐现场'}).click()
  assert.equal(await input.inputValue(), '音乐现场')
}

function scenarios(cases) {
  const scenarios = []
  if (cases.has('controls')) {
    scenarios.push(...dialogScenarios())
    scenarios.push({name: 'search-layer', dir: 'artifacts/ui-plugin/storybook', url: 'iframe.html?id=library-tools--search-layer&viewMode=story', target: '.search-suggestions', width: 900, height: 600, action: searchLayer})
    scenarios.push({name: 'navigation', dir: 'artifacts/ui-plugin/storybook', url: 'iframe.html?id=library-tools--navigation&viewMode=story', target: '.rail-button', width: 390, height: 700, action: navigation})
    for (const name of ['ready', 'light', 'plugin', 'glass', 'empty', 'disabled', 'loading', 'long', 'error-state', 'selected']) {
      const phone = ['ready', 'plugin', 'long', 'error-state'].includes(name)
      scenarios.push({name, dir: 'artifacts/ui-plugin/storybook', url: 'iframe.html?id=library-tools--' + name + '&viewMode=story', target: '.preview', width: phone ? 393 : 764, height: phone ? 852 : 640, action: controls})
    }
  }
  if (cases.has('application') || cases.has('window'))
    scenarios.push({
      name: 'desktop',
      dir: 'dist',
      target: '.app-shell',
      width: 900,
      height: 652,
      action: async page => {
        await button(page, '搜索').first().click()
        await page.getByLabel('搜索歌曲、歌手、BV 号或链接').first().click()
      }
    })
  if (cases.has('large'))
    scenarios.push({
      name: 'large',
      dir: 'dist-large-screen',
      target: '.large-shell',
      width: 1280,
      height: 720,
      action: async page => {
        await button(page, '搜索').first().click()
        await page.locator('[data-focus=search-input]').click()
      }
    })
  if (cases.has('window')) for (const [name, id, target, width, height] of windows) scenarios.push({name, dir: 'dist', url: 'index.html?window=' + id, target, width, height})
  return scenarios
}
async function run(browser, out, {dir, name, url = 'index.html', target, width, height, action}) {
  const page = await browser.newPage({viewport: {width, height}, reducedMotion: 'reduce', serviceWorkers: 'block'})
  page.setDefaultTimeout(7000)
  const errors = []
  page.on('pageerror', e => errors.push(e.message))
  const trace = page.context().tracing
  await trace.start({screenshots: true, snapshots: true})
  const path = join(out, name)
  try {
    await serve(page, dir)
    await page.goto('http://localhost/' + url)
    await page.locator(target).waitFor()
    await page.evaluate(() => document.fonts.ready.then(() => true))
    await page.screenshot({path: path + '.png', animations: 'disabled'})
    const layout = await page.evaluate(metrics)
    assert.ok(layout.scrollWidth <= width + 1, name + ' exceeds viewport')
    await action?.(page)
    assert.deepEqual(errors, [])
    await trace.stop()
    return {name, layout}
  } catch (error) {
    console.error(name, error.message, errors)
    await page.screenshot({path: path + '-failed.png'})
    await writeFile(path + '-failed.json', JSON.stringify(await page.evaluate(metrics), null, 2))
    await trace.stop({path: path + '.zip'})
    throw error
  } finally {
    await page.close()
  }
}
export async function preview(cases, out) {
  const browser = await chromium.launch({executablePath: process.env.CHROMIUM_PATH})
  try {
    const reports = []
    for (const scenario of scenarios(cases)) reports.push(await run(browser, out, scenario))
    return {engine: browser.version(), reports}
  } finally {
    await browser.close()
  }
}

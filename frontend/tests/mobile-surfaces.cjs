// Run from frontend after npm run build, with playwright and pngjs on NODE_PATH.
// Only browser inputs and API data are simulated. Serve the built SW unchanged.
const { chromium, webkit } = require('playwright')
const { PNG } = require('pngjs')
const assert = require('node:assert/strict')
const http = require('node:http')
const fs = require('node:fs')
const path = require('node:path')
const { execFileSync } = require('node:child_process')

const commit = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
const output = process.argv[2] || 'mobile-results'
fs.mkdirSync(output, { recursive: true })
const save = (name, data) => fs.writeFileSync(path.join(output, name + '.json'), JSON.stringify(data, null, 2) + '\n')
const book = { bookUrl: 'https://fixture.invalid/book', name: '山间笔记', author: '读者', origin: 'https://fixture.invalid', totalChapterNum: 1, durChapterIndex: 0, durChapterTitle: '第一章 晨光' }
const chapters = [{ title: book.durChapterTitle, url: book.bookUrl + '/1', index: 0, bookUrl: book.bookUrl }]
const api = {
  getUserInfo: { userInfo: { username: 'test' }, secure: false },
  getShelfBookWithCacheInfo: [book], getBookshelf: [book], getShelfBook: book,
  getChapterList: chapters, getBookContent: Array.from({ length: 64 }, (_, i) =>
    (i + 1) + ' 清晨，薄雾沿着山脚散开。小路穿过竹林，溪水缓缓流向远处的村庄。').join('\n'),
}
const types = { '.js': 'text/javascript', '.html': 'text/html', '.css': 'text/css', '.webmanifest': 'application/manifest+json', '.svg': 'image/svg+xml', '.png': 'image/png' }
const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://fixture')
  if (url.pathname.startsWith('/reader3/')) {
    res.setHeader('Content-Type', 'application/json')
    return res.end(JSON.stringify({ isSuccess: true, data: api[path.basename(url.pathname)] ?? [] }))
  }
  const file = url.pathname === '/' ? '/index.html' : url.pathname
  if (!/^\/[\w./-]+$/.test(file) || file.includes('..') || !fs.statSync('dist' + file, { throwIfNoEntry: false })?.isFile()) {
    res.writeHead(404)
    return res.end()
  }
  res.setHeader('Content-Type', types[path.extname(file)] || 'application/octet-stream')
  res.end(fs.readFileSync('dist' + file))
})

const profiles = { android: [412, 915, 0], iphone: [390, 844, 44], ipad: [820, 1180, 24] }
const white = '#ffffff', dark = '#1e1e1e', green = '#e0f0e8', warm = '#f5e6ce', night = '#141414'
const presets = ['#f5ede4', white, warm, green, '#dce8f0', '#f5e4e8', '#eaeaea', '#808080', night]
const full = color => color === '#fff' ? white : color
const rgb = color => 'rgb(' + color.slice(1).match(/../g).map(n => parseInt(n, 16)).join(', ') + ')'
const settle = page => page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))))
let origin
async function setup(browser, profile, standalone, prefs = {}, system = 'dark', sw = false) {
  const [width, height, inset] = profiles[profile]
  const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 1, isMobile: true,
    hasTouch: true, colorScheme: system, serviceWorkers: sw ? 'allow' : 'block' })
  const page = await context.newPage()
  page.setDefaultTimeout(20000)
  const errors = []
  page.on('pageerror', e => { errors.push(e.message); console.warn(e.message) })
  await page.route('https://**/*', r => r.abort())
  if (standalone || inset) await page.route('**/*.css', async route => {
    const response = await route.fetch()
    let css = (await response.text()).replace(/env\(safe-area-inset-top(?:,\s*0px)?\)/g, 'var(--fixture-inset,' + inset + 'px)')
    if (standalone) css = css.replace(/\(display-mode:\s*standalone\)/g, '(min-width:0px)')
    await route.fulfill({ response, body: css })
  })
  await page.addInitScript(({ standalone, prefs }) => {
    if (standalone) {
      const match = window.matchMedia.bind(window)
      window.matchMedia = q => match(q.replace(/\(display-mode:\s*standalone\)/g, '(min-width:0px)'))
      Object.defineProperty(navigator, 'standalone', { value: true })
    }
    if (prefs === null) Object.defineProperty(window, 'localStorage', { get() { throw new DOMException('disabled', 'SecurityError') } })
    else for (const [k, v] of Object.entries(prefs)) localStorage.setItem(k, v)
    window.paints = []
    window.hints = []
    new MutationObserver(list => {
      for (const m of list) if (m.target.name === 'theme-color') window.hints.push([m.oldValue, m.target.content])
    }).observe(document, { subtree: true, attributes: true, attributeFilter: ['content'], attributeOldValue: true })
    function record() {
      const root = document.documentElement
      const hint = document.querySelector('meta[name=theme-color]')?.content
      const el = document.querySelector('.app-topbar,.reader-view,.card')
      if (hint) {
        const entry = [hint, getComputedStyle(root).backgroundColor, el?.className, el && getComputedStyle(el).backgroundColor]
        if (JSON.stringify(window.paints.at(-1)) !== JSON.stringify(entry)) window.paints.push(entry)
      }
      requestAnimationFrame(record)
    }
    requestAnimationFrame(record)
  }, { standalone, prefs })
  return { page, context, errors }
}

async function check(page, label, expected, inset, standalone, capture = true) {
  await settle(page)
  const m = await page.evaluate(() => {
    const el = s => document.querySelector(s)
    const style = s => getComputedStyle(el(s))
    const rect = e => {
      if (!e) return null
      const { x, y, width, height } = e.getBoundingClientRect ? e.getBoundingClientRect() : e
      return [x, y, width, height].map(n => +n.toFixed(2))
    }
    const reader = el('.reader-view')
    const line = el('.chapter-title') || [...document.querySelectorAll('.chapter-text p')].find(p => {
      const r = p.getBoundingClientRect()
      return r.right > 0 && r.left < innerWidth && r.bottom > 0 && r.top < innerHeight
    })
    let firstLine
    if (line) {
      const range = document.createRange()
      range.selectNodeContents(line)
      firstLine = rect(range.getClientRects()[0])
    }
    return {
      viewport: [innerWidth, innerHeight], standalone: matchMedia('(display-mode: standalone)').matches,
      hint: [...document.querySelectorAll('meta[name=theme-color]')].map(m => m.content),
      nav: el('meta[name=msapplication-navbutton-color]').content, scheme: style('html').colorScheme,
      root: style('html').backgroundColor, canvas: el('#app') && style('#app').backgroundColor,
      accent: style('html').getPropertyValue('--color-primary').trim(),
      surface: style('.app-topbar,.reader-view,body:has(.card)').backgroundColor,
      header: rect(el('.app-topbar')), search: rect(el('.search-box input')),
      padding: parseFloat(style('.app-topbar,.reader-view,body:has(.card)').paddingTop),
      edge: rect(el('.reader-edge-top')), edgeColor: reader && style('.reader-edge-top').backgroundColor,
      scroll: rect(el('.reader-scroll-container')), scrollTop: el('.reader-scroll-container')?.scrollTop,
      firstLine, sidebar: rect(el('.reader-sidebar')), toolbar: rect(el('.reader-toolbar')),
      paragraph: rect(el('.chapter-title') ? el('.chapter-text p') : line), transform: el('.horizontal-pages')?.style.transform,
    }
  })
  const png = await page.screenshot()
  if (capture) fs.writeFileSync(path.join(output, label + '.png'), png)
  const { data, width } = PNG.sync.read(png)
  const sample = (x, y) => '#' + data.subarray((y * width + x) * 4, (y * width + x) * 4 + 3).toString('hex')
  m.pixels = [sample(2, 0), sample(Math.floor(width / 2), 0), sample(width - 3, 0)]
  if (m.edge && m.edge[3]) {
    // At the seam avoid the sidebar shadow in landscape and scrolling text in portrait.
    m.seamX = width > m.viewport[1] ? Math.floor(width / 2) : 2
    m.pixels.push(sample(m.seamX, m.edge[3] - 1), sample(m.seamX, m.edge[3]))
  }
  const row = { label, expected, inset, ...m }
  try {
    assert.equal(m.standalone, standalone)
    assert.deepEqual(m.hint.map(full), [expected])
    assert.equal(full(m.nav), expected)
    assert.equal(m.root, rgb(expected))
    assert.equal(m.surface, rgb(expected))
    assert.equal(m.scheme, expected === night || expected === dark ? 'dark' : 'light')
    for (const pixel of m.pixels) assert.equal(pixel, expected)
    if (m.header) {
      assert.equal(m.padding, inset)
      assert.equal(m.header[1], 0)
      assert.equal(m.header[2], width)
      if (m.search) {
        const [x, y, w, h] = m.search
        assert(x >= 0 && x + w <= width && y >= inset && y + h <= m.header[3] && w > 0 && h > 0)
      }
      assert.equal(m.canvas, rgb(expected === white ? '#faf9f7' : night))
      assert.equal(m.accent, expected === white ? '#d4812a' : '#e6a35c')
    }
    if (m.edge) {
      const top = inset + (standalone ? 20 : 0)
      assert.equal(m.padding, top)
      assert.deepEqual(m.edge, [0, 0, width, top])
      assert.equal(m.edgeColor, rgb(expected))
      assert.equal(m.scroll[1], top)
      assert.equal(m.canvas, rgb(expected))
      for (const box of [m.sidebar, m.toolbar]) {
        if (box) assert(box[1] >= top && box[1] + box[3] <= m.viewport[1])
      }
      if (!m.scrollTop) {
        assert(m.firstLine && m.firstLine[0] >= 0 && m.firstLine[0] + m.firstLine[2] <= width + 1)
        assert(m.firstLine[1] >= top && m.firstLine[1] + m.firstLine[3] < m.viewport[1])
        assert(m.paragraph[1] >= top && m.paragraph[1] < m.viewport[1])
      }
    }
  } catch (error) { console.error(row); throw error }
  return row
}


async function sequence(browser, profile, standalone) {
  const [width, height, inset] = profiles[profile]
  const id = profile + (standalone ? '-standalone' : '-tab')
  const { page, context, errors } = await setup(browser, profile, standalone)
  const rows = []
  const take = async (state, color, top = inset, capture = true) => {
    console.log(id, state)
    rows.push(await check(page, id + '-' + state, color, top, standalone, capture))
  }
  const toggle = () => page.locator('[title="切换主题"]').click()
  const center = () => page.mouse.click(width / 2, height / 2)
  const controls = async () => {
    if (width <= 768 && !await page.locator('.m-top-item').first().isVisible()) await center()
  }
  const settings = async () => {
    await controls()
    await page.locator('.m-top-item,.sidebar-item').filter({ hasText: '设置' }).click()
    await page.locator('.swatch').first().waitFor()
  }
  const close = async () => {
    await page.locator('.reader-overlay').evaluate(el => el.click())
    await page.locator('.reader-overlay').waitFor({ state: 'detached' })
    if (await page.locator('.m-top-item').first().isVisible()) await center()
    await page.waitForTimeout(350)
  }
  try {
    await page.goto(origin)
    await page.locator('.book-name').first().waitFor()
    const manifest = await page.evaluate(async () => {
      const url = document.querySelector('link[rel=manifest]').href
      const res = await fetch(url)
      return { url, status: res.status, body: await res.json(), apple: document.querySelector('meta[name=apple-mobile-web-app-status-bar-style]').content,
        viewport: document.querySelector('meta[name=viewport]').content }
    })
    assert.equal(manifest.apple, 'default')
    assert.match(manifest.viewport, /viewport-fit=cover/)
    assert.equal(manifest.status, 200)
    const app = manifest.body
    assert.equal(app.display, 'standalone')
    assert.equal(app.theme_color, white)
    assert.equal(app.background_color, white)
    const start = new URL(app.start_url, manifest.url)
    assert(start.href.startsWith(new URL(app.scope, manifest.url).href))
    assert.equal(start.href, origin + '/')
    if (standalone) {
      await page.goto(start.href)
      await page.locator('.book-name').first().waitFor()
    }
    await take('light', white)
    const startup = await page.evaluate(() => ({ paints, hints }))
    for (const paint of startup.paints) assert.equal(full(paint[0]), white)
    await toggle()
    await take('dark', dark)
    await toggle()
    await page.locator('.search-box input').fill('山间')
    await page.locator('.search-submit').click()
    await page.locator('.search-results').waitFor()
    await take('search', white, inset, false)
    await page.locator('.search-clear').click()
    await page.locator('.book-name').first().click()
    await page.locator('.chapter-title').waitFor()
    await page.waitForTimeout(600)
    await take('book', presets[0])
    if (id === 'android-tab') {
      await settings()
      for (const [i, expected] of presets.entries()) {
        await page.locator('.swatch').nth(i).click()
        await settle(page)
        const result = await page.evaluate(() => [document.querySelector('meta[name=theme-color]').content, getComputedStyle(document.querySelector('.reader-view')).backgroundColor])
        assert.deepEqual(result, [expected, rgb(expected)])
        rows.push({ preset: i, expected, result })
      }
      await page.evaluate(() => {
        const swatches = document.querySelectorAll('.swatch')
        for (const index of [0, 3, 8, 2, 6, 3]) swatches[index].click()
      })
      await close()
      await take('rapid', green)
      await page.goBack()
      await page.locator('.app-topbar').waitFor()
      await take('back', white)
      await page.goForward()
      await page.locator('.chapter-title').waitFor()
      await take('forward', green)
      await page.reload()
      await page.locator('.chapter-title').waitFor()
      await page.locator('.toast').waitFor({ state: 'detached' })
      const direct = await page.evaluate(() => ({ paints, hints }))
      for (const paint of direct.paints) assert.equal(paint[0], green)
      rows.push({ direct })
      await take('direct', green)
    }
    await settings()
    await page.locator('.swatch').nth(3).click()
    await close()
    await take('green', green)
    if (inset) {
      await page.setViewportSize({ width, height: height - 88 })
      await page.waitForTimeout(400)
      await take('short', green)
      await page.evaluate(() => document.documentElement.style.setProperty('--fixture-inset', '0px'))
      await take('zero', green, 0)
      await page.setViewportSize({ width: height, height: width })
      await page.waitForTimeout(500)
      await take('landscape', green, 0)
      if (profile === 'iphone') {
        const reaches = await page.evaluate(() => [...document.querySelectorAll('.reader-sidebar,.reader-toolbar')].map(bar => {
          const last = bar.querySelector('.sidebar-items.bottom .sidebar-item:last-child,button:last-child')
          const end = bar.getBoundingClientRect().bottom
          bar.scrollTop = bar.scrollHeight
          const bottom = last.getBoundingClientRect().bottom
          bar.scrollTop = 0
          return { end, bottom }
        }))
        assert.equal(reaches.length, 2)
        for (const { end, bottom } of reaches) assert(bottom <= end + 1)
        rows.push({ landscapeControls: reaches })
      }
      await page.evaluate(() => document.documentElement.style.removeProperty('--fixture-inset'))
      await page.setViewportSize({ width, height })
      await page.waitForTimeout(500)
      await take('portrait', green)
    }
    const scroll = page.locator('.reader-scroll-container')
    await scroll.evaluate(el => el.scrollTo({ top: 320, behavior: 'instant' }))
    await take('scroll', green)
    assert(rows.at(-1).scrollTop > 200)
    // The reader intentionally dismisses controls on scroll. Wait for that
    // event before tapping the center to open them again.
    await scroll.evaluate(el => new Promise(resolve => {
      if (!el.scrollTop) return resolve()
      el.addEventListener('scroll', () => resolve(), { once: true })
      el.scrollTo({ top: 0, behavior: 'instant' })
    }))
    await settle(page)
    assert.equal(await scroll.evaluate(el => el.scrollTop), 0)
    await settings()
    await page.locator('.swatch').nth(2).click()
    await close()
    await take('warm', warm)
    await settings()
    await page.getByText('左右翻页', { exact: true }).click()
    await close()
    await page.locator('.horizontal-page').nth(1).waitFor({ state: 'attached' })
    await take('horizontal', warm)
    const before = rows.at(-1).transform
    await page.mouse.click(width * 0.8, height * 0.8)
    await page.waitForTimeout(400)
    await take('turn', warm)
    assert.notEqual(rows.at(-1).transform, before)
    await controls()
    if (width <= 768) await page.locator('.m-btn').last().click()
    else await page.locator('[title="夜间模式"]').click()
    if (await page.locator('.m-top-item').first().isVisible()) await center()
    await page.waitForTimeout(350)
    await take('night', night)
    await controls()
    await page.locator('.m-top-item,.sidebar-item').filter({ hasText: '首页' }).click()
    await page.locator('.book-name').first().waitFor()
    await take('return', dark)
    await page.evaluate(() => {
      document.querySelector('meta[name=theme-color]').content = '#123456'
      window.dispatchEvent(new Event('pageshow'))
    })
    await take('resume', dark, inset, false)
    await toggle()
    await take('retoggle', white, inset, false)
    if (inset) {
      await page.evaluate(() => document.documentElement.style.setProperty('--fixture-inset', '0px'))
      await page.setViewportSize({ width: height, height: width })
      await page.waitForTimeout(400)
      await take('landscape-header', white, 0)
    }
    assert.deepEqual(errors, [])
    save(id, { commit, engine: browser.browserType().name(), version: browser.version(), standalone, manifest, startup, rows, errors })
  } catch (e) {
    console.error((await page.locator('body').innerText()).slice(0, 350))
    await page.screenshot({ path: path.join(output, id + '-failure.png') })
    throw e
  } finally { await context.close() }
}


async function startupCases(browser) {
  const rows = []
  const cases = [
    ['absent', {}, 'dark', white],
    ['light', { theme: 'light', 'reader-isNight': 'true' }, 'dark', white],
    ['dark', { theme: 'dark' }, 'light', dark],
    ['legacy', { 'reader-isNight': 'true' }, 'light', dark],
    ['invalid', { theme: 'purple', 'reader-isNight': '???' }, 'dark', white],
    ['invalid-legacy', { theme: 'purple', 'reader-isNight': 'true' }, 'light', dark],
    ['disabled', null, 'dark', white],
  ]
  for (const [key, prefs, system, expected] of cases) {
    console.log('startup', key)
    const { page, context, errors } = await setup(browser, 'android', false, prefs, system)
    const gate = Promise.withResolvers()
    await page.route(/\/assets\/index-[^/]+\.js$/, async route => { await gate.promise; await route.continue() })
    await page.goto(origin, { waitUntil: 'commit' })
    await page.waitForSelector('#app', { state: 'attached' })
    await settle(page)
    const early = await page.evaluate(() => ({
      pending: !document.querySelector('[data-v-app]'), root: getComputedStyle(document.documentElement).backgroundColor,
      hint: [...document.querySelectorAll('meta[name=theme-color]')].map(n => n.content),
    }))
    assert(early.pending)
    assert.equal(early.root, rgb(expected))
    assert.deepEqual(early.hint, [expected])
    const pixel = PNG.sync.read(await page.screenshot()).data.subarray(0, 3).toString('hex')
    assert.equal('#' + pixel, expected)
    gate.resolve()
    await page.locator('.app-topbar').waitFor()
    await page.waitForTimeout(300)
    const mounted = await check(page, 'boot-' + key, expected, 0, false, false)
    const trace = await page.evaluate(() => ({ paints, hints }))
    for (const paint of trace.paints) {
      assert.equal(full(paint[0]), expected)
      assert.equal(paint[1], rgb(expected))
      if (paint[2]) assert.equal(paint[3], rgb(expected))
    }
    for (const [, hint] of trace.hints) assert.equal(full(hint), expected)
    assert.deepEqual(errors, [])
    rows.push({ key, prefs, system, expected, early, pixel, mounted, trace, errors })
    await context.close()
  }
  for (const [key, prefs, system, expected] of cases) {
    console.log('offline', key)
    const { page, context, errors } = await setup(browser, 'android', false, prefs, system, true)
    await page.goto(origin)
    await page.waitForFunction(() => navigator.serviceWorker.controller && document.querySelector('.app-topbar'))
    await page.waitForTimeout(500)
    await context.setOffline(true)
    const fallback = await page.goto(origin + '/uncached-' + key)
    assert(fallback.fromServiceWorker())
    await page.locator('.card').waitFor()
    const offline = await check(page, 'offline-' + key, expected, 0, false, ['dark','light'].includes(key))
    const colors = await page.evaluate(() => {
      const css = s => getComputedStyle(document.querySelector(s))
      return { text: css('.card').color, card: css('.card').backgroundColor, opacity: css('p').opacity,
        button: css('.btn').backgroundColor, buttonText: css('.btn').color }
    })
    assert.equal(colors.text, rgb(expected === white ? '#2d241b' : '#f2f2f2'))
    await context.setOffline(false)
    await page.locator('#entry').click()
    await page.locator('.app-topbar').waitFor()
    const reconnect = await check(page, 'reconnect-' + key, expected, 0, false, false)
    assert.deepEqual(errors, [])
    rows.push({ key, servedByWorker: true, offline, colors, reconnect, errors })
    await context.close()
  }
  save('startup', { commit, engine: browser.version(), rows })
}



// Measure actual glyphs, including continuation lines that have no paragraph indent.
// A partial intersection with either fixed control is enough to fail the test.
function measureReaderText() {
  const box = r => [r.x, r.y, r.width, r.height].map(n => +n.toFixed(2))
  const scroll = document.querySelector('.reader-scroll-container')
  const clip = scroll.getBoundingClientRect()
  const bars = ['.reader-sidebar', '.reader-toolbar'].map(s => document.querySelector(s)?.getBoundingClientRect())
  const hits = { left: 0, right: 0 }
  const examples = []
  const lines = new Map()
  const range = document.createRange()
  const pages = [...document.querySelectorAll('.horizontal-page')]
  const active = pages.find(p => Math.abs(p.getBoundingClientRect().left) < 1)
  if (pages.length && !active) throw new Error('No horizontal page is aligned to the viewport')
  const text = (active || scroll).querySelector('.chapter-text')
  let measured = 0
  for (const p of text.querySelectorAll('p')) {
    const bounds = p.getBoundingClientRect()
    if (bounds.bottom <= clip.top || bounds.top >= clip.bottom) continue
    const walker = document.createTreeWalker(p, NodeFilter.SHOW_TEXT)
    while (walker.nextNode()) {
      const n = walker.currentNode
      for (let i = 0; i < n.length; i++) {
        if (!n.data[i].trim()) continue
        range.setStart(n, i)
        range.setEnd(n, i + 1)
        const r = range.getBoundingClientRect()
        if (!r.width || !r.height || r.bottom <= clip.top || r.top >= clip.bottom) continue
        measured++
        const line = lines.get(r.top) || { left: r.left, right: r.right, top: r.top, bottom: r.bottom }
        line.left = Math.min(r.left, line.left)
        line.right = Math.max(r.right, line.right)
        lines.set(r.top, line)
        bars.forEach((bar, k) => {
          if (!bar || r.left >= bar.right || r.right <= bar.left || r.top >= bar.bottom || r.bottom <= bar.top) return
          const side = k ? 'right' : 'left'
          hits[side]++
          if (examples.length < 4) examples.push({ side, char: n.data[i], rect: box(r) })
        })
      }
    }
  }
  const bodies = pages.map(page => [...page.querySelectorAll('.chapter-text p')].map(p => p.textContent).join(''))
  const pageIndex = pages.indexOf(active)
  const start = active ? bodies.slice(0, pageIndex).join('').length : null
  const end = active ? start + bodies[pageIndex].length : null
  const visible = [...lines.values()]
  const overflow = pages.filter(p => {
    const body = p.querySelector('.chapter-text')
    return body.scrollHeight > body.clientHeight + 1 || body.scrollWidth > body.clientWidth + 1
  }).length
  return {
    viewport: [innerWidth, innerHeight], scrollTop: scroll.scrollTop, clip: box(clip),
    bars: bars.map(b => b ? box(b) : null), measured, hits, examples,
    lines: lines.size, firstLine: visible[0], lastLine: visible.at(-1),
    minX: Math.min(...visible.map(line => line.left)), maxX: Math.max(...visible.map(line => line.right)),
    pageCount: pages.length, pageIndex, start, end, overflow,
    transition: active && getComputedStyle(active.parentElement).transitionDuration,
    pageWidth: active?.getBoundingClientRect().width, column: box(text.getBoundingClientRect()),
    chapter: [...scroll.querySelectorAll('.chapter-text p')].map(p => p.textContent).join(''),
  }
}

async function verifyReaderText(browser, profile, standalone, wrapped) {
  const original = api.getBookContent
  const mode = standalone ? 'standalone' : 'tab'
  const id = [profile, mode, wrapped ? 'wrapped' : 'original'].join('-')
  const phone = profile === 'iphone'
  const { context, page, errors } = await setup(browser, profile, standalone)
  const rows = []
  if (wrapped) api.getBookContent = original.split('\n').map(p => p.repeat(4)).join('\n')
  const expected = api.getBookContent.replaceAll('\n', '')
  const inspect = async (state, pageIndex, delay = 650) => {
    await page.waitForTimeout(delay)
    const { chapter, ...row } = await page.evaluate(measureReaderText)
    const name = id + '-' + state
    console.log(name, row.measured, 'glyphs', row.hits, 'overflow', row.overflow)
    await page.screenshot({ path: path.join(output, name + '.png') })
    assert.equal(chapter, expected, name + ' lost, repeated or reordered text')
    assert(row.measured > 0 && row.lines > 0, name)
    assert.deepEqual(row.hits, { left: 0, right: 0 }, JSON.stringify(row.examples))
    assert.equal(row.scrollTop, state === 'scrolled' ? 320 : 0)
    const [width] = row.viewport
    if (width > 768) {
      const [left, right] = row.bars
      assert(left && right && left[2] && right[2])
      assert(row.minX >= left[0] + left[2] && row.maxX <= right[0], name)
    } else {
      assert.deepEqual(row.bars, [null, null])
      assert.equal(row.column[0], 24)
    }
    if (state === 'reflow' || state === 'settled') assert.equal(parseFloat(row.transition), 0)
    if (state.startsWith('turn') || state === 'next') assert(parseFloat(row.transition) > 0)
    if (state !== 'vertical' && state !== 'scrolled') {
      assert.equal(row.pageWidth, width)
      assert(row.pageCount > 1 && row.pageIndex >= 0)
      if (pageIndex !== undefined) assert.equal(row.pageIndex, pageIndex)
      assert(row.end > row.start, name)
      assert.equal(row.overflow, 0, name)
      assert(row.firstLine.top >= row.clip[1] && row.lastLine.bottom <= row.clip[1] + row.clip[3])
    }
    rows.push({ state, chapterCharacters: chapter.length, exactChapterMatch: true, ...row })
    return row
  }
  try {
    await page.goto(origin)
    await page.locator('.book-name').first().click()
    await page.locator('.chapter-title').waitFor()
    if (phone) {
      await page.evaluate(() => document.documentElement.style.setProperty('--fixture-inset', '0px'))
      await page.setViewportSize({ width: 844, height: 390 })
    }
    await inspect('vertical')
    const scroll = page.locator('.reader-scroll-container')
    await scroll.evaluate(el => el.scrollTo({ top: 320, behavior: 'instant' }))
    await inspect('scrolled')
    await scroll.evaluate(el => el.scrollTo({ top: 0, behavior: 'instant' }))
    await settle(page)
    await page.locator('.sidebar-item').filter({ hasText: '设置' }).click()
    await page.locator('.swatch').nth(2).click()
    await page.getByText('左右翻页', { exact: true }).click()
    await page.locator('.reader-overlay').evaluate(el => el.click())
    await page.locator('.reader-overlay').waitFor({ state: 'detached' })
    await page.locator('.horizontal-page').nth(1).waitFor({ state: 'attached' })
    let before = await inspect('first', 0)
    assert.equal(before.start, 0)
    const rotate = phone || wrapped
    for (let turn = 1; turn <= (rotate ? 6 : 1); turn++) {
      await page.mouse.click(phone ? 675 : 656, phone ? 312 : 944)
      const after = await inspect(turn === 1 ? 'turn' : 'turn' + turn, turn)
      assert.equal(after.start, before.end, id + ' discontinuous turn ' + turn)
      before = after
    }
    if (rotate) {
      if (phone) await page.evaluate(() => document.documentElement.style.removeProperty('--fixture-inset'))
      await page.setViewportSize(phone ? { width: 390, height: 844 } : { width: 1180, height: 820 })
      const reflow = await inspect('reflow', undefined, 1600)
      assert(reflow.start <= before.start && before.start < reflow.end, id + ' skipped reading position')
      const settled = await inspect('settled', reflow.pageIndex, 1600)
      assert.deepEqual([settled.start, settled.end], [reflow.start, reflow.end], id + ' position drift')
      await page.mouse.click(phone ? 312 : 944, phone ? 675 : 656)
      const next = await inspect('next', settled.pageIndex + 1)
      assert.equal(next.start, settled.end, id + ' discontinuous turn after rotation')
    }
    assert.deepEqual(errors, [])
    save(id, { commit, engine: browser.browserType().name(), version: browser.version(), profile, standalone, wrapped, rows })
  } finally {
    api.getBookContent = original
    await context.close()
  }
}

async function main() {
  await new Promise(resolve => server.listen(0, '127.0.0.2', resolve))
  origin = 'http://127.0.0.2:' + server.address().port
  console.log(commit, 'node', process.version, 'playwright', require('playwright/package.json').version)
  for (const type of [chromium, webkit]) {
    const targets = Object.keys(profiles).filter(name => (name === 'android') === (type === chromium) && (!process.env.PROFILE || process.env.PROFILE === name))
    if (!targets.length) continue
    const browser = await type.launch(type === chromium ? { executablePath: process.env.CHROMIUM_PATH } : {})
    console.log(type.name(), browser.version())
    try {
      if (!process.env.BOOT_ONLY) for (const standalone of [false, true]) {
        for (const profile of targets) {
          if (!process.env.TEXT_ONLY) await sequence(browser, profile, standalone)
          if (type === webkit) {
            for (const wrapped of [false, true]) await verifyReaderText(browser, profile, standalone, wrapped)
          }
        }
      }
      if (type === chromium) await startupCases(browser)
    } finally { await browser.close() }
  }
}
main().catch(e => { console.error(e); process.exitCode = 1 }).finally(() => server.close())

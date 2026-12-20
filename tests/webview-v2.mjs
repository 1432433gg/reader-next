// Disposable test only. All pages and prompt controls are generated here.
import { strict as assert } from 'node:assert'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, resolve, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'

const dist = dirname(resolve(process.env.WEBVIEW_TEST_ENTRY))
const { Renderer } = await import(pathToFileURL(resolve(dist, '../render/renderer.js')))
const { createRenderServer } = await import(pathToFileURL(resolve(dist, 'server.js')))
const key = process.env.WEBVIEW_INTERACTIVE_TOKEN
const scratch = await mkdtemp(join(tmpdir(), 'reader-v2-'))
async function listen(server, host = '127.0.0.1') {
  server.listen(0, host)
  await once(server, 'listening')
  return 'http://' + host + ':' + server.address().port
}

let challenge = false
let emptyTag
let unlabeled
let renew = false
let hits = []
const site = createServer(async (req, res) => {
  const chunks = []
  for await (const b of req) chunks.push(b)
  hits.push([req.method, req.url, Buffer.concat(chunks).toString()])
  assert.equal(req.headers['x-webview-interactive-token'], undefined)
  res.setHeader('content-type', 'text/html; charset=utf-8')
  const accepted = req.headers.cookie?.includes('fixture=yes')
  if ((challenge && !accepted && !req.url.startsWith('/accepted')) || (renew && req.url === '/two')) {
    res.writeHead(403, { 'cf-mitigated': 'challenge' })
    return res.end('<form action="/accepted' + req.url + '"><button autofocus>Fixture consent</button></form>')
  }
  if (req.url.startsWith('/accepted')) {
    res.setHeader('set-cookie', 'fixture=yes; Path=/; HttpOnly')
  }
  const path = req.url.replace('/accepted', '').split('?')[0]
  if (path === '/search' && emptyTag) {
    return res.end(`<main><${emptyTag}>没有找到相关书籍</${emptyTag}></main>`)
  }
  if (path === '/slow') return setTimeout(() => res.end('ready'), 3500)
  if (path.startsWith('/header/') || path.startsWith('/control/')) {
    const home = '<a href="/">示例书城</a>'
    const headers = {
      header: `<header>${home}</header>`,
      banner: `<div role="banner">${home}</div>`,
      links: `${home}<a rel="up" href="/toc">章节列表</a>`,
    }
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20"><path d="M6 3L14 10L6 17" stroke="black" fill="none"/></svg>'
    const next = '<a href="/next" rel="next" aria-label="下一章">下一章'
    const icon = next + `<img width="20" height="20" alt="下一章" src="data:image/svg+xml,${encodeURIComponent(svg)}"></a>`
    const controls = {icon, text:next+'</a>', nav:`<nav>${icon}</nav>`}
    const tag = path.split('/')[2]
    const control = controls[tag] ?? '<nav><a href="/next">下一章</a></nav>'
    const chapter = `<article id="chapter"><h1>第一章</h1>${control}</article>`
    const paragraph = '<p>春日山谷，微風輕拂樹梢。</p>'
    return res.end(`<!doctype html><body>${headers[tag] ?? ''}${chapter}
      <script>setTimeout(()=>document.querySelector("article").insertAdjacentHTML("beforeend",${JSON.stringify(paragraph)}),2600)</script></body>`)
  }
  if (path.startsWith('/body/')) {
    const [, , marker, timing] = path.split('/')
    const cls = marker === 'wrapper' ? ' class="sponsored"' : ''
    const paragraph = '<p>春日山谷，微風輕拂樹梢。</p>'
    const content = timing === 'static' ? paragraph :
      `<script>setTimeout(()=>document.body.insertAdjacentHTML("beforeend",${JSON.stringify(paragraph)}),1200)</script>`
    return res.end(`<!doctype html><body><article${cls}><a rel="sponsored" href="/promo">广告</a></article>${content}</body>`)
  }
  if (unlabeled && (path === '/search' || path === '/one')) {
    const search = path === '/search'
    const ad = search ? '<a class="banner" aria-label="广告" href="/promo">广告</a>' :
      '<a href="/promo"><img alt="广告" width="48" height="28" src="data:image/svg+xml,%3Csvg%20xmlns=%22http://www.w3.org/2000/svg%22/%3E"></a>'
    const result = search ? '<article><a href="/book">简体與繁體书名</a></article>' : '<p>春日山谷，微風輕拂樹梢。</p>'
    const insert = 'document.getElementById("result").innerHTML=' + JSON.stringify(result)
    if (unlabeled === 'article' || unlabeled === 'div') {
      const sponsor = `<${unlabeled} class="sponsored"><a rel="sponsored" href="/promo">广告</a></${unlabeled}>`
      return res.end(`<!doctype html>${sponsor}<main id="result"></main><script>setTimeout(()=>${insert},1200)</script>`)
    }
    const script = unlabeled === 'fetch' ? `fetch("/slow").then(r=>r.text()).then(()=>${insert})` :
      `setTimeout(()=>${insert},2600)`
    return res.end(`<main>${ad}<div id="result"></div><script>${script}</script></main>`)
  }
  const pages = {
    '/search': '<article><a href="/book">简体书名與繁體書名</a></article>',
    '/book': '<h1>简体书名與繁體書名</h1><a class="catalog" href="/toc">目录</a>',
    '/toc': '<article><a href="/one">第一章</a></article><article><a href="/two">第二章</a></article>',
    '/one': '<p>春风吹过山谷，遠方燈火漸明。</p>',
    '/two': '<p>山間清泉，流水无声。</p>',
  }
  if (!pages[path]) return res.writeHead(404).end()
  const banner = path === '/one'
    ? '<a href="/promo"><img width="48" height="28" src="data:image/svg+xml,%3Csvg%20xmlns=%22http://www.w3.org/2000/svg%22/%3E"></a>'
    : '<a href="/promo">广告</a>'
  res.end('<nav><button>下一页</button></nav><main>' + banner + '<div id="results">加载中…</div></main><script>setTimeout(()=>{document.querySelector("#results").innerHTML=' + JSON.stringify(pages[path]) + '},1800)</script>')
})
const tunnel = process.env.WEBVIEW_TEST_TUNNEL
const bookSourceUrl = await listen(site, tunnel ? '192.0.2.1' : '127.0.0.1')
const source = {
  bookSourceUrl, bookSourceName: 'WebView v2 fixture', enabled: true,
  searchUrl: '/search,' + JSON.stringify({method:'POST', body:'q=fixture'}),
  // The sponsored article is still in the returned HTML, outside the book list.
  ruleSearch: { bookList:'main@article', name:'a@text', bookUrl:'a@href' },
  ruleBookInfo: { name:'h1@text', tocUrl:'.catalog@href' },
  ruleToc: { chapterList:'article', chapterName:'a@text', chapterUrl:'a@href' },
  ruleContent: { content:'p@text' },
}
const search = { key:'简体书名', bookSourceUrl }
try {
  for (const edition of (tunnel ? ['full'] : ['absent','lite','full'])) {
    const renderer = new Renderer(12000, 4, undefined, undefined, undefined, edition)
    const service = createRenderServer(renderer, 12000, key)
    const endpoint = tunnel || (edition === 'absent' ? '' : await listen(service))
    const port = createServer()
    const reader = await listen(port)
    port.close()
    await once(port, 'close')
    const child = spawn(resolve(process.env.READER_TEST_BIN), [], {cwd:scratch,env:{
      ...process.env, SERVER_HOST:'127.0.0.1', SERVER_PORT:new URL(reader).port, SECURE:'false',
      DATABASE_URL:'sqlite:storage/reader.db?mode=rwc', STORAGE_DIR:'storage', REMOTE_WEBVIEW_URL:endpoint,
      CHAPTER_UPDATE_INTERVAL_HOURS:'0',
    },stdio:['ignore','ignore','inherit']})
    async function call(op, body, foreground) {
      const response = await fetch(reader + '/reader3/' + op, op === 'getBookshelf' ? {} : {
        method:'POST', headers:{'content-type':'application/json', ...(foreground && {'x-reader-operation':foreground})},
        body:JSON.stringify(body),
      })
      const text = await response.text()
      if (endpoint) assert.ok(!text.includes(endpoint))
      assert.ok(!text.includes(key))
      const payload = JSON.parse(text)
      if (!payload.isSuccess) throw new Error(payload.errorMsg)
      return payload.data
    }
    async function prompt(op, body, stage, cancel = false) {
      const foreground = randomUUID()
      const result = call(op, body, foreground).then(data=>({data}),error=>({error}))
      let event
      for (let i=0; i<90 && !event; i++) {
        await delay(120)
        event = await call('webviewPending', foreground)
      }
      if (!event) throw (await result).error ?? new Error('No pending prompt')
      assert.equal(event.stage, stage)
      assert.equal(event.origin, bookSourceUrl)
      assert.equal(await call('webviewPending', randomUUID()), null)
      const action = (action,input) => call('webviewVerification',{id:event.id,operation:event.operation,action,input})
      assert.equal((await call('webviewVerification',{...event, operation:randomUUID(), action:'frame'})).status,'closed')
      assert.equal((await action('frame')).status,'frame')
      if (cancel) {
        await action('cancel')
        assert.match((await result).error.message,/取消/)
        return
      }
      // Synthetic form, no real site or CAPTCHA.
      assert.equal((await action('input',{kind:'key',key:'Enter',origin:event.origin})).status,'accepted')
      assert.equal((await action('continue')).status,'accepted')
      const outcome = await result
      if (outcome.error) throw outcome.error
      assert.equal((await action('frame')).status,'closed')
      return outcome.data
    }
    try {
      for (let i=0;i<100;i++) {
        if (await fetch(reader+'/health').then(r=>r.ok,()=>false)) break
        await delay(100)
      }
      if (tunnel || edition === 'absent') await call('saveBookSource',source)
      const saved = await call('getBookSource',{bookSourceUrl})
      const pref = force=>call('webviewPreference',{bookSourceUrl,force})
      assert.deepEqual(await pref(),{force:false,edition})
      assert.deepEqual(await call('searchBook',search),[])
      await pref(true)
      hits = []
      if (edition==='absent') {
        await assert.rejects(call('searchBook',search),/WebView/)
        assert.equal(hits.length,0)
      } else {
        for (const tag of ['h2','div']) {
          emptyTag = tag
          hits = []
          assert.deepEqual(await call('searchBook',search,randomUUID()),[])
          assert.deepEqual(hits.filter(h=>h[1]==='/search'),[['POST','/search','q=fixture']])
          console.log('PASS',edition,tag,'没有找到相关书籍, empty Reader list, one POST')
        }
        emptyTag = undefined
        // Exercise the review pages without an explicit wait or any loading
        // label. Count the initiating document separately from its own fetch.
        for (unlabeled of ['fetch','timer','article','div']) {
          hits = []
          const start = Date.now()
          const results = await call('searchBook',search,randomUUID())
          const searchMs = Date.now() - start
          assert.equal(results.length,1)
          assert.equal(results[0].name,'简体與繁體书名')
          assert.equal(results[0].bookUrl,bookSourceUrl+'/book')
          assert.deepEqual(hits.filter(h=>h[1]==='/search'),[['POST','/search','q=fixture']])
          const pending = unlabeled === 'fetch' ? 1 : 0
          assert.equal(hits.filter(h=>h[1]==='/slow').length,pending)
          const chapterStart = Date.now()
          const body = await call('getBookContent',{
            bookUrl:results[0].bookUrl,chapterUrl:bookSourceUrl+'/one',bookSourceUrl,refresh:1,
          },randomUUID())
          const chapterMs = Date.now() - chapterStart
          assert.equal(body.trim(),'春日山谷，微風輕拂樹梢。')
          assert.deepEqual(hits.filter(h=>h[1]==='/one'),[['GET','/one','']])
          assert.equal(hits.filter(h=>h[1]==='/slow').length,2*pending)
          console.log('PASS unlabeled',JSON.stringify({
            edition,mode:unlabeled,wait:0,searchMs,chapterMs,title:results[0].name,
            bookPath:new URL(results[0].bookUrl).pathname,body:body.trim(),
            requests:hits.filter(h=>h[1]!=='/favicon.ico').map(h=>h.slice(0,2)),
          }))
        }
        unlabeled = undefined
        async function freshChapter(path) {
          hits = []
          const start = Date.now()
          const body = await call('getBookContent',{
            bookUrl:bookSourceUrl+'/book',chapterUrl:bookSourceUrl+path,bookSourceUrl,refresh:1,
          },randomUUID())
          assert.equal(body.trim(),'春日山谷，微風輕拂樹梢。')
          const requests = hits.filter(h=>h[1]!=='/favicon.ico')
          assert.deepEqual(requests,[['GET',path,'']])
          return {edition,wait:0,ms:Date.now()-start,body:body.trim(),requests}
        }
        // Each fresh URL starts with site navigation and an empty chapter.
        for (const tag of ['header','banner','links']) {
          const result = await freshChapter('/header/'+tag)
          console.log('PASS header',JSON.stringify({tag,...result}))
        }
        for (const tag of ['icon','text','nav']) {
          const result = await freshChapter('/control/'+tag)
          console.log('PASS control',JSON.stringify({tag,...result}))
        }
        // No main landmark. The source's p@text rule must see the real sibling
        // paragraph even when the promotion marker is only on the nested link.
        for (const marker of ['link','wrapper']) {
          for (const timing of ['static','delayed']) {
            const result = await freshChapter(`/body/${marker}/${timing}`)
            console.log('PASS body',JSON.stringify({marker,timing,...result}))
          }
        }
        challenge = true
        await assert.rejects(call('searchBook',search),/验证/)
        assert.equal(await call('webviewPending',randomUUID()),null)
        hits = []
        let books
        if (edition==='lite') {
          await assert.rejects(call('searchBook',search,randomUUID()),/验证/)
          assert.equal(hits.length,1)
          hits = []
          challenge = false
          books = await call('searchBook',search,randomUUID())
        } else {
          books = await prompt('searchBook',search,'search')
        }
        assert.deepEqual(hits.filter(h=>h[1]==='/search'),[['POST','/search','q=fixture']])
        assert.equal(books[0].name,'简体书名與繁體書名')
        const {bookUrl,bookRequestId} = books[0]
        assert.equal(bookUrl,bookSourceUrl+'/book')
        assert.ok(bookRequestId && bookRequestId !== 'http')
        const book = await call('getBookInfo',{url:bookUrl,bookRequestId,bookSourceUrl},randomUUID())
        assert.equal(book.tocUrl,bookSourceUrl+'/toc')
        const list = await call('getChapterList',{bookUrl,bookSourceUrl,tocUrl:book.tocUrl,tocRequestId:book.tocRequestId,refresh:1},randomUUID())
        assert.equal(list.length,2)
        const chapter = i=>({bookUrl,bookSourceUrl,chapterUrl:list[i].url,chapterRequestId:list[i].chapterRequestId,refresh:1})
        assert.match(await call('getBookContent',chapter(0),randomUUID()),/春风吹过山谷，遠方燈火漸明。/)
        assert.equal(hits.filter(h=>h[1]==='/one').length,1)
        console.log('PASS',edition,'1800 ms, wait=0, one search POST, /book, 简体书名與繁體書名, one GET, 春风吹过山谷，遠方燈火漸明。')
        assert.match(await call('getBookContent',chapter(1),randomUUID()),/山間清泉，流水无声。/)
        assert.equal(hits.filter(h=>h[1].startsWith('/accepted')).length,edition==='full'?1:0)
        await call('saveBook',{...book,origin:bookSourceUrl,durChapterIndex:1,durChapterPos:42})
        const shelf = await call('getBookshelf',{})
        const savedBook = shelf.find(item=>item.bookUrl===bookUrl)
        assert.ok(savedBook)
        if (edition==='full') {
          renew = true
          await prompt('getBookContent',chapter(1),'chapter',true)
          assert.match(await call('getBookContent',{...chapter(1),refresh:0}),/山間清泉/)
          assert.match(await prompt('getBookContent',chapter(1),'chapter'),/山間清泉/)
          renew = false
          await call('saveBookSource',source)
          await assert.rejects(call('getBookContent',chapter(0)),/验证/)
        }
      }
      challenge = false
      const beforeReset = await call('getBookshelf',{})
      assert.deepEqual(await pref(false),{edition,force:false})
      assert.deepEqual(await call('getBookshelf',{}),beforeReset)
      assert.deepEqual(await call('getBookSource',{bookSourceUrl}),saved)
      assert.deepEqual(await call('searchBook',search),[])
      console.log('PASS',edition,'follow/force/reset, source JSON and expected routing', hits.map(h=>h.slice(0,2)))
    } finally {
      if (child.exitCode===null) {child.kill();await once(child,'exit')}
      await renderer.close()
      service.close()
    }
  }
} finally {
  site.close()
  await rm(scratch,{recursive:true,force:true})
}

// Provide a separately built Reader v1.2.7 via READER_BASE_BIN. No browser
// storage is involved in this test. Both binaries use one temporary directory.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'

if (!process.env.READER_BASE_BIN) {
  console.log('SKIP populated upgrade requires READER_BASE_BIN')
  process.exit(0)
}
const dist = dirname(resolve(process.env.WEBVIEW_TEST_ENTRY))
const { Renderer } = await import(pathToFileURL(resolve(dist, '../render/renderer.js')))
const { createRenderServer } = await import(pathToFileURL(resolve(dist, 'server.js')))
const renderer = new Renderer(8000, 3, undefined, undefined, undefined, 'lite')
const service = createRenderServer(renderer, 8000, process.env.WEBVIEW_INTERACTIVE_TOKEN)
const dir = await mkdtemp(join(tmpdir(), 'reader-upgrade-'))
const secret = randomUUID()
let offline = false, requests = 0, catalogs = 0, child, api
const text = '已缓存的测试内容，今天晴天。'
const site = createServer((req,res) => {
  res.setHeader('Content-Type','text/html; charset=utf-8')
  if (req.url === '/toc') {
    catalogs++
    return res.end('<article><a href="/one">第一章</a></article>')
  }
  if (req.url === '/one') {
    requests++
    if (!offline) return res.end('<p>' + text + '</p>')
    return res.writeHead(503).end('Fixture offline')
  }
  res.writeHead(404).end()
})
async function listen(server) {
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  return 'http://127.0.0.1:' + server.address().port
}
const origin = await listen(site)
const endpoint = await listen(service)
const other = origin + '/other'
const bookUrl = origin + '/book', tocUrl = origin + '/toc'
const source = {
  bookSourceUrl:origin, bookSourceName:'Upgrade fixture', enabled:true,
  ruleToc:{chapterList:'article',chapterName:'a@text',chapterUrl:'a@href'},
  ruleContent:{content:'p@text'},
}
async function stop() {
  if (child?.exitCode === null && child.signalCode === null) {
    child.kill()
    await once(child,'exit')
  }
}
async function start(bin) {
  const port = createServer()
  api = await listen(port)
  await new Promise(resolve => port.close(resolve))
  child = spawn(resolve(bin), [], {cwd:dir,stdio:['ignore','ignore','inherit'],env:{
    ...process.env, SERVER_HOST:'127.0.0.1', SERVER_PORT:new URL(api).port,
    STORAGE_DIR:'storage', DATABASE_URL:'sqlite:storage/reader.db?mode=rwc',
    SECURE:'true', SECURE_KEY:secret, CHAPTER_UPDATE_INTERVAL_HOURS:'0', REMOTE_WEBVIEW_URL:endpoint,
  }})
  for(let i=0;i<100;i++) {
    if(await fetch(api+'/health').then(r=>r.ok,()=>false)) return
    await sleep(100)
  }
  throw Error('Reader startup failed')
}
async function call(op, body, user='alice') {
  const response = await fetch(api+'/reader3/'+op, {
    method:'POST', headers:{'content-type':'application/json','X-Secure-Key':secret,'X-User-NS':user},
    body:JSON.stringify(body),
  })
  const result = await response.json()
  if (!result.isSuccess) throw Error(op+' '+result.errorMsg)
  return result.data
}
async function catalog(bookSourceUrl=origin,user='alice') {
  const before = catalogs
  const list = await call('getChapterList',{bookSourceUrl,bookUrl,tocUrl,refresh:1},user)
  assert.equal(catalogs-before,1)
  assert.equal(list[0].url,origin+'/one')
  return list[0].chapterRequestId
}
async function read(label, chapterRequestId, expected, count, bookSourceUrl=origin, user='alice') {
  const before = requests
  const result = call('getBookContent',{bookUrl,chapterUrl:origin+'/one',chapterRequestId,bookSourceUrl},user)
  if (expected) assert.equal(await result,text)
  else await assert.rejects(result,/getBookContent/)
  assert.equal(requests-before,count,label)
  console.log('PASS server',label,chapterRequestId,expected?text:'no cached text','upstream',requests-before)
}
try {
  await start(process.env.READER_BASE_BIN)
  await call('saveBookSource',source)
  await call('saveBook',{bookUrl,tocUrl,origin,name:'测试书',author:'测试',durChapterIndex:0,durChapterPos:42})
  const old = await catalog()
  assert.equal(old,'http')
  await read('v1.2.7 seed',old,true,1)
  await read('v1.2.7 hot',old,true,0)
  const book = await call('getShelfBook',{url:bookUrl})
  const rules = await call('getBookSource',{bookSourceUrl:origin})
  await stop()
  await start(process.env.READER_TEST_BIN)
  assert.deepEqual(await call('getShelfBook',{url:bookUrl}),book)
  assert.deepEqual(await call('getBookSource',{bookSourceUrl:origin}),rules)
  const pref = force=>call('webviewPreference',{bookSourceUrl:origin,force})
  assert.equal((await pref()).force,false)
  const id = await catalog()
  assert.match(id,/^[a-f0-9]{32}$/)
  offline = true
  await read('follow',id,true,0)
  await read('restored v1 ID',old,true,0)
  await call('saveBookSource',source,'bob')
  const bob = await catalog(origin,'bob')
  assert.notEqual(bob,id)
  // Ordinary HTTP retries a 503 twice. The renderer sends a single request.
  await read('other user',bob,false,3,origin,'bob')
  await call('saveBookSource',{...source,bookSourceUrl:other})
  const second = await catalog(other)
  assert.notEqual(second,id)
  await read('other source',second,false,3,other)
  assert.equal((await pref(true)).force,true)
  const forced = await catalog()
  assert.notEqual(forced,id)
  await read('force',forced,false,1)
  assert.equal((await pref(false)).force,false)
  assert.equal(await catalog(),id)
  await read('reset',id,true,0)
  assert.deepEqual(await call('getShelfBook',{url:bookUrl}),book)
  assert.deepEqual(await call('getBookSource',{bookSourceUrl:origin}),rules)
} finally {
  await stop()
  await renderer.close()
  for (const server of [service,site]) { server.closeAllConnections(); server.close() }
  await rm(dir,{recursive:true,force:true})
}

import type { BookChapter } from '../types'
import { md5 } from 'js-md5'

const DB_NAME = 'reader-browser-cache'
const DB_VERSION = 1
const STORE_NAME = 'chapters'
let dbPromise: Promise<IDBDatabase> | null = null

export interface BrowserChapterCacheRecord {
  key: string
  bookUrl: string
  chapterUrl: string
  chapterTitle: string
  content: string
  size: number
  updatedAt: number
}

export interface BrowserBookCacheSummary {
  bookUrl: string
  cachedChapterCount: number
  bytes: number
  updatedAt: number
}

function cacheKey(bookUrl: string, chapterUrl: string, requestId?: string) {
  if (requestId && requestId !== 'http') {
    return '\0' + JSON.stringify([bookUrl, chapterUrl, requestId])
  }
  return `${bookUrl}::${chapterUrl}`
}

function openDb(): Promise<IDBDatabase> {
  if (!dbPromise) {
    dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(DB_NAME, DB_VERSION)

      request.onerror = () => reject(request.error)
      request.onsuccess = () => {
        const db = request.result
        db.onversionchange = () => {
          db.close()
          dbPromise = null
        }
        resolve(db)
      }
      request.onupgradeneeded = () => {
        const db = request.result
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          const store = db.createObjectStore(STORE_NAME, { keyPath: 'key' })
          store.createIndex('bookUrl', 'bookUrl', { unique: false })
          store.createIndex('updatedAt', 'updatedAt', { unique: false })
        }
      }
    }).catch((error: unknown) => {
      dbPromise = null
      throw error
    })
  }
  return dbPromise!
}

async function withStore<T>(mode: IDBTransactionMode, handler: (store: IDBObjectStore) => Promise<T>): Promise<T> {
  const db = await openDb()
  return new Promise<T>((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, mode)
    const store = tx.objectStore(STORE_NAME)

    handler(store)
      .then((result) => {
        tx.oncomplete = () => {
          resolve(result)
        }
        tx.onerror = () => {
          reject(tx.error)
        }
      })
      .catch((error) => {
        reject(error)
      })
  })
}

function requestToPromise<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}

interface LegacyRead {
  source: string
  title: string
}

// Mirror LinkRole::Chapter for a plain, single-user follow request only.
// This is an identity comparison, never an authentication credential.
export function plainFollowId(source: string, chapter: string) {
  const url = /%3[fFdD]|%26/.test(chapter)
    ? chapter.replace(/%3f/ig, '?').replace(/%26/g, '&').replace(/%3d/ig, '=').replace(/%23/g, '#')
    : chapter
  const scope = 'webview-request-chapter-' + md5(source.trim() + '\0' + url.trim())
  return md5('follow\0default\0' + scope + '\0')
}

export async function getBrowserCachedChapter(bookUrl: string, chapterUrl: string, chapterRequestId?: string, legacy?: LegacyRead) {
  // An old catalog is not proof that its unscoped browser row belongs to the
  // active reader. A miss still permits Reader's server-side cache lookup.
  if (chapterRequestId === 'http' && !legacy) return null
  // A restored v1 session may still refer to a chapter already migrated.
  const plain = legacy && plainFollowId(legacy.source, chapterUrl)
  const id = chapterRequestId === 'http' && plain ? plain : chapterRequestId
  const key = cacheKey(bookUrl, chapterUrl, id)
  const migrate = legacy && id === plain
  return withStore(migrate ? 'readwrite' : 'readonly', async (store) => {
    const record: BrowserChapterCacheRecord | undefined = await requestToPromise(store.get(key))
    if (record || !migrate) return record?.content || null
    const old: BrowserChapterCacheRecord | undefined = await requestToPromise(store.get(cacheKey(bookUrl, chapterUrl)))
    if (!old?.content.trim() || old.bookUrl !== bookUrl || old.chapterUrl !== chapterUrl ||
        old.chapterTitle !== legacy.title) return null
    await requestToPromise(store.put({ ...old, key }))
    await requestToPromise(store.delete(old.key))
    return old.content
  })
}

export async function setBrowserCachedChapter(params: {
  bookUrl: string
  chapterUrl: string
  chapterRequestId?: string
  chapterTitle?: string
  content: string
}) {
  return withStore('readwrite', async (store) => {
    const record: BrowserChapterCacheRecord = {
      key: cacheKey(params.bookUrl, params.chapterUrl, params.chapterRequestId),
      bookUrl: params.bookUrl,
      chapterUrl: params.chapterUrl,
      chapterTitle: params.chapterTitle || '',
      content: params.content,
      size: new Blob([params.content]).size,
      updatedAt: Date.now(),
    }
    await requestToPromise(store.put(record))
  })
}

export async function deleteBrowserBookCache(bookUrl: string) {
  return withStore('readwrite', async (store) => {
    const index = store.index('bookUrl')
    const records = await requestToPromise(index.getAll(IDBKeyRange.only(bookUrl)))
    await Promise.all((records as BrowserChapterCacheRecord[]).map((record) => requestToPromise(store.delete(record.key))))
  })
}

export async function countBrowserBookCache(bookUrl: string, chapters?: readonly BookChapter[]) {
  return (await listBrowserCachedChapterUrls(bookUrl, chapters)).size
}

export async function listBrowserCachedChapterUrls(bookUrl: string, chapters?: readonly BookChapter[]) {
  return withStore('readonly', async (store) => {
    const index = store.index('bookUrl')
    const records = await requestToPromise(index.getAll(IDBKeyRange.only(bookUrl))) as BrowserChapterCacheRecord[]
    if (!chapters) return new Set(records.map((record) => record.chapterUrl).filter(Boolean))
    const keys = new Set(records.map((record) => record.key))
    return new Set(chapters
      .filter((chapter) => keys.has(cacheKey(bookUrl, chapter.url, chapter.chapterRequestId)))
      .map((chapter) => chapter.url))
  })
}

export async function listBrowserCacheSummary(): Promise<BrowserBookCacheSummary[]> {
  return withStore('readonly', async (store) => {
    const records = await requestToPromise(store.getAll())
    const summaryMap = new Map<string, BrowserBookCacheSummary>()
    const seen = new Set<string>()

    ;(records as BrowserChapterCacheRecord[]).forEach((record) => {
      const current = summaryMap.get(record.bookUrl) || {
        bookUrl: record.bookUrl,
        cachedChapterCount: 0,
        bytes: 0,
        updatedAt: 0,
      }
      const identity = JSON.stringify([record.bookUrl, record.chapterUrl])
      if (!seen.has(identity)) {
        seen.add(identity)
        current.cachedChapterCount += 1
      }
      current.bytes += record.size || 0
      current.updatedAt = Math.max(current.updatedAt, record.updatedAt || 0)
      summaryMap.set(record.bookUrl, current)
    })

    return Array.from(summaryMap.values()).sort((a, b) => b.updatedAt - a.updatedAt)
  })
}

export async function clearAllBrowserCache() {
  return withStore('readwrite', async (store) => {
    await requestToPromise(store.clear())
  })
}

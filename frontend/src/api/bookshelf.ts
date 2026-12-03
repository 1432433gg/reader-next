import http from './http'
import { readInteractiveChapter, type ChapterVerificationOptions } from './verification'
import type { Book, BookChapter, BookGroup, ChapterUpdateStatus } from '../types'

export function getBookshelf() {
  return http.get<Book[]>('/getBookshelf').then((r) => r.data)
}

export function getBookshelfWithCacheInfo() {
  return http.get<Book[]>('/getShelfBookWithCacheInfo').then((r) => r.data)
}

export function getShelfBook(url: string) {
  return http.post<Book>('/getShelfBook', { url }).then((r) => r.data)
}

export function saveBook(book: Partial<Book>) {
  return http.post<Book>('/saveBook', book).then((r) => r.data)
}

export function saveBooks(books: Partial<Book>[]) {
  return http.post<Book[]>('/saveBooks', books).then((r) => r.data)
}

export function uploadBookCover(bookUrl: string, file: File) {
  const data = new FormData()
  data.append('file', file)
  return http.post<Book>('/uploadBookCover', data, {
    params: { bookUrl },
    headers: { 'Content-Type': 'multipart/form-data' },
  }).then((r) => r.data)
}

export function resetBookCover(bookUrl: string) {
  return http.post<Book>('/resetBookCover', { bookUrl }).then((r) => r.data)
}

export function uploadTxtBook(file: File) {
  const formData = new FormData()
  formData.append('file', file)
  return http.post<Book>('/uploadTxtBook', formData, {
    headers: { 'Content-Type': 'multipart/form-data' },
  }).then((r) => r.data)
}

export function uploadEpubBook(file: File) {
  const formData = new FormData()
  formData.append('file', file)
  return http.post<Book>('/uploadEpubBook', formData, {
    headers: { 'Content-Type': 'multipart/form-data' },
  }).then((r) => r.data)
}

export function uploadPdfBook(file: File) {
  const formData = new FormData()
  formData.append('file', file)
  return http.post<Book>('/uploadPdfBook', formData, {
    headers: { 'Content-Type': 'multipart/form-data' },
  }).then((r) => r.data)
}

export function uploadMobiBook(file: File) {
  const formData = new FormData()
  formData.append('file', file)
  return http.post<Book>('/uploadMobiBook', formData, {
    headers: { 'Content-Type': 'multipart/form-data' },
  }).then((r) => r.data)
}

export function deleteBook(book: Partial<Book>) {
  return http.post<string>('/deleteBook', book).then((r) => r.data)
}

export function deleteBooks(books: Partial<Book>[]) {
  return http.post<{ deleted: number }>('/deleteBooks', books).then((r) => r.data)
}

export function getBookInfo(url: string, origin?: string, bookRequestId?: string) {
  return http.post<Book>('/getBookInfo', { url, bookSourceUrl: origin, bookRequestId }).then((r) => r.data)
}

export function getChapterList(params: {
  bookUrl?: string
  tocUrl?: string
  bookRequestId?: string
  tocRequestId?: string
  bookSourceUrl?: string
  refresh?: number
}) {
  return http.post<BookChapter[]>('/getChapterList', params).then((r) => r.data)
}

export function getBookContent(params: {
  bookUrl?: string
  chapterUrl?: string
  chapterRequestId?: string
  bookRequestId?: string
  bookSourceUrl?: string
  index?: number
  refresh?: number
}, verification?: ChapterVerificationOptions) {
  if (verification) return readInteractiveChapter(params, verification)
  return http.post<string>('/getBookContent', params).then((r) => r.data)
}

export function saveBookProgress(params: {
  bookUrl: string
  index: number
  position?: number
}) {
  return http.post<string>('/saveBookProgress', params).then((r) => r.data)
}

export function deleteBookCache(bookUrl: string) {
  return http.post('/deleteBookCache', { bookUrl }).then((r) => r.data)
}

// ─── Groups ───
export function getBookGroups() {
  return http.get<BookGroup[]>('/getBookGroups').then((r) => r.data)
}

export function saveBookGroup(group: BookGroup) {
  return http.post<string>('/saveBookGroup', group).then((r) => r.data)
}

export function deleteBookGroup(groupId: number) {
  return http.post<string>('/deleteBookGroup', { groupId }).then((r) => r.data)
}

export function saveBookGroupId(bookUrl: string, groupId: number) {
  return http.post<string>('/saveBookGroupId', { bookUrl, groupId }).then((r) => r.data)
}

export function setBookSource(params: {
  bookUrl: string
  newUrl: string
  bookRequestId?: string
  bookSourceUrl: string
}) {
  return http.post<Book>('/setBookSource', params).then((r) => r.data)
}

// ─── Cover helper ───
export function getCoverUrl(coverUrl?: string) {
  if (!coverUrl) return ''
  if (/^\/reader3\/bookCover\/[0-9a-f-]{36}$/.test(coverUrl)) return coverUrl
  if (coverUrl.startsWith('http') || coverUrl.startsWith('/')) {
    return `/reader3/cover?path=${encodeURIComponent(coverUrl)}`
  }
  return coverUrl
}

// ─── 新章节自动检查 ───
export function getChapterUpdateStatus() {
  return http.get<ChapterUpdateStatus>('/getChapterUpdateStatus').then((r) => r.data)
}

/** 让服务端在后台立即检查一次当前用户书架；started=false 表示已经有检查在进行 */
export function checkChapterUpdates() {
  return http.post<{ started: boolean }>('/checkChapterUpdates').then((r) => r.data)
}

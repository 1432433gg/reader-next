import { defineStore } from 'pinia'
import { ref, computed, reactive, watch } from 'vue'
import { useAppStore } from './app'
import { useBookshelfStore } from './bookshelf'
import {
  getChapterList,
  getBookContent,
  getShelfBook,
  saveBookProgress,
  setBookSource as apiSetBookSource,
} from '../api/bookshelf'
import type { ChapterVerificationOptions, VerificationRequest } from '../api/verification'
import {
  getBookmarks,
  saveBookmark,
  deleteBookmark as apiDeleteBookmark,
  deleteBookmarks as apiDeleteBookmarks,
} from '../api/bookmark'
import { getReplaceRules } from '../api/replaceRule'
import type { Book, BookChapter, Bookmark, ReplaceRule } from '../types'
import { getBrowserCachedChapter, setBrowserCachedChapter } from '../utils/browserCache'
import { isLocalTxtBook } from '../utils/localBook'
import { saveRecentReadBook } from '../utils/recentBooks'

const READER_SESSION_KEY = 'reader-last-session'
const READER_READ_HISTORY_PREFIX = 'reader-read-history:'
const SERVER_PROGRESS_SCALE = 10000

interface PersistedReaderSession {
  book: Book
  chapters: BookChapter[]
  currentIndex: number
  chapterScrollProgress: number
  updatedAt: number
}

/* ─── Reading config type ─── */
export interface ReadConfig {
  fontSize: number
  fontWeight: number
  fontFamily: string
  lineHeight: number
  paragraphSpacing: number
  firstLineIndent: boolean
  fontColor: string
  pageWidth: number
  pageMode: 'auto' | 'mobile'
  readMethod: '上下滑动' | '左右翻页' | '上下滚动' | '上下滚动2'
  animateDuration: number
  autoPageMode: 'pixel' | 'paragraph'
  scrollPixel: number
  pageSpeed: number
  clickAction: 'next' | 'auto' | 'none'
  selectAction: 'popup' | 'ignore'
  chineseMode: 'simplified' | 'traditional'
  specialMode: 'normal' | 'simple'
  enablePreload: boolean
}

const defaultConfig: ReadConfig = {
  fontSize: 18,
  fontWeight: 400,
  fontFamily: 'system',
  lineHeight: 1.8,
  paragraphSpacing: 0.2,
  firstLineIndent: true,
  fontColor: '',
  pageWidth: 800,
  pageMode: 'auto',
  readMethod: '上下滑动',
  animateDuration: 300,
  autoPageMode: 'pixel',
  scrollPixel: 1,
  pageSpeed: 1000,
  clickAction: 'auto',
  selectAction: 'ignore',
  chineseMode: 'simplified',
  specialMode: 'normal',
  enablePreload: true,
}

// 默认字号：手机 20，电脑 18（和阅读页一样，宽度不超过 768 算手机）
function defaultFontSize() {
  return typeof window !== 'undefined' && window.innerWidth <= 768 ? 20 : defaultConfig.fontSize
}

function defaultReadConfig(): ReadConfig {
  return { ...defaultConfig, fontSize: defaultFontSize() }
}

function loadConfig(): ReadConfig {
  try {
    const saved = localStorage.getItem('readConfig')
    if (saved) return migrateLegacyReadConfig(JSON.parse(saved))
  } catch { /* ignore */ }
  return defaultReadConfig()
}

function migrateLegacyReadConfig(saved: Partial<ReadConfig> & Record<string, unknown>): ReadConfig {
  // 只保留当前版本认识的配置项，旧版本留下的多余字段（例如已删除的面板设置）直接丢弃
  const normalized: Record<string, unknown> = {}
  for (const key of Object.keys(defaultConfig)) {
    if (key in saved) normalized[key] = saved[key]
  }
  const defaults = defaultReadConfig()
  const merged = { ...defaults, ...normalized } as ReadConfig
  merged.fontSize = normalizeNumber(merged.fontSize, defaults.fontSize, 1)
  merged.fontWeight = normalizeNumber(merged.fontWeight, defaultConfig.fontWeight, 1)
  merged.lineHeight = normalizeNumber(merged.lineHeight, defaultConfig.lineHeight, 0.1)
  merged.paragraphSpacing = normalizeNumber(merged.paragraphSpacing, defaultConfig.paragraphSpacing, 0)
  merged.pageWidth = normalizeNumber(merged.pageWidth, defaultConfig.pageWidth, 1)
  merged.animateDuration = normalizeNumber(merged.animateDuration, defaultConfig.animateDuration, 0)
  merged.scrollPixel = normalizeNumber(merged.scrollPixel, defaultConfig.scrollPixel, 1)
  merged.pageSpeed = normalizeNumber(merged.pageSpeed, defaultConfig.pageSpeed, 1)
  return merged
}

function normalizeNumber(value: unknown, fallback: number, min = Number.NEGATIVE_INFINITY) {
  return typeof value === 'number' && Number.isFinite(value) && value >= min ? value : fallback
}

/* ─── Theme presets ─── */
export interface ThemePreset {
  name: string
  body: string
  content: string
  fontColor: string
  popup: string
}

export const themePresets: ThemePreset[] = [
  { name: '默认', body: '#f5ede4', content: '#fff9f0', fontColor: '#333', popup: '#fff' },
  { name: '纯白', body: '#ffffff', content: '#ffffff', fontColor: '#333', popup: '#fff' },
  { name: '琥珀', body: '#f5e6ce', content: '#faf0e4', fontColor: '#5b4636', popup: '#faf0e4' },
  { name: '薄荷', body: '#e0f0e8', content: '#eaf5ef', fontColor: '#2d4a3e', popup: '#eaf5ef' },
  { name: '天蓝', body: '#dce8f0', content: '#e8f0f6', fontColor: '#2c3e50', popup: '#e8f0f6' },
  { name: '粉白', body: '#f5e4e8', content: '#faf0f3', fontColor: '#4a2d36', popup: '#faf0f3' },
  { name: '浅灰', body: '#eaeaea', content: '#f5f5f5', fontColor: '#333', popup: '#f5f5f5' },
  { name: '暗灰', body: '#808080', content: '#999', fontColor: '#eee', popup: '#888' },
  { name: '暗夜', body: '#141414', content: '#16213e', fontColor: '#c8c8c8', popup: '#141414' },
]

/* ─── Font presets ─── */
export const fontPresets = [
  { label: '系统', value: 'system', family: '' },
  { label: '黑体', value: 'heiti', family: '"SimHei", "STHeiti", "Heiti SC", sans-serif' },
  { label: '楷体', value: 'kaiti', family: '"KaiTi", "STKaiti", "BiauKai", serif' },
  { label: '宋体', value: 'songti', family: '"SimSun", "STSong", "Songti SC", serif' },
  { label: '仿宋', value: 'fangsong', family: '"FangSong", "STFangsong", serif' },
]

interface TTSOptions {
  onStart?: () => void
  onEnd?: () => void
  onError?: (event?: SpeechSynthesisErrorEvent | Error) => void
}

interface SpeechConfig {
  voiceName: string
  speechRate: number
  speechPitch: number
  stopAfterMinutes: number
}

const defaultSpeechConfig: SpeechConfig = {
  voiceName: '',
  speechRate: 1,
  speechPitch: 1,
  stopAfterMinutes: 0,
}

function loadSpeechConfig(): SpeechConfig {
  try {
    const saved = localStorage.getItem('reader-speechConfig')
    if (saved) return migrateSpeechConfig(JSON.parse(saved) as Partial<SpeechConfig>)
  } catch { /* ignore */ }
  return { ...defaultSpeechConfig }
}

function migrateSpeechConfig(saved: Partial<SpeechConfig>): SpeechConfig {
  const merged: SpeechConfig = {
    voiceName: typeof saved.voiceName === 'string' ? saved.voiceName : defaultSpeechConfig.voiceName,
    speechRate: defaultSpeechConfig.speechRate,
    speechPitch: defaultSpeechConfig.speechPitch,
    stopAfterMinutes: defaultSpeechConfig.stopAfterMinutes,
  }
  merged.speechRate = normalizeNumber(saved.speechRate, defaultSpeechConfig.speechRate, 0.5)
  merged.speechPitch = normalizeNumber(saved.speechPitch, defaultSpeechConfig.speechPitch, 0.5)
  merged.stopAfterMinutes = normalizeNumber(saved.stopAfterMinutes, defaultSpeechConfig.stopAfterMinutes, 0)
  return merged
}

function isSafariSpeechFallbackMode() {
  if (typeof navigator === 'undefined') return false
  const ua = navigator.userAgent || ''
  const vendor = navigator.vendor || ''
  const isAppleEngine = /Apple/i.test(vendor) || /iPhone|iPad|iPod/i.test(ua)
  return isAppleEngine && /Safari/i.test(ua) && !/Chrome|Chromium|CriOS|Edg|EdgiOS|Firefox|FxiOS|OPR|OPT|SamsungBrowser|Android/i.test(ua)
}

export const useReaderStore = defineStore('reader', () => {
  type ReaderPanel = 'catalog' | 'settings' | 'bookshelf' | 'source' | 'bookmark' | 'rule' | 'cache' | null
  const appStore = useAppStore()
  const shelfStore = useBookshelfStore()
  const book = ref<Book | null>(null)
  const chapters = ref<BookChapter[]>([])
  const currentIndex = ref(0)
  const content = ref('')
  const loading = ref(false)
  const chaptersLoading = ref(false)
  const loadError = ref('')
  let failedChapterIndex: number | null = null
  const bookmarks = ref<Bookmark[]>([])
  const replaceRules = ref<ReplaceRule[]>([])
  const preloadedContent = ref<Map<number, string>>(new Map()) // index -> content
  const isAutoScrolling = ref(false)
  const chapterScrollProgress = ref(0)
  const readChapterKeys = ref<Set<string>>(new Set())
  const progressDirty = ref(false)
  const lastServerProgressKey = ref('')
  // 每次打开/清空书籍都递增；异步请求只能更新发起时的阅读会话。
  const bookSessionId = ref(0)
  let chapterRequestId = 0
  const chapterVerification = ref<VerificationRequest | null>(null)
  let chapterRequest: AbortController | null = null
  let preloadTimer: ReturnType<typeof setTimeout> | null = null

  function closeChapterVerification() {
    chapterRequest?.abort()
    chapterRequest = null
    chapterVerification.value = null
  }

  function startChapterVerification(isCurrent: () => boolean): ChapterVerificationOptions {
    closeChapterVerification()
    const request = new AbortController()
    chapterRequest = request
    return {
      signal: request.signal,
      update(pending, completedId) {
        if (!isCurrent() || request.signal.aborted) return
        if (pending || chapterVerification.value?.id === completedId) chapterVerification.value = pending
      },
    }
  }

  function beginBookSession(nextBook: Book | null) {
    closeChapterVerification()
    bookSessionId.value += 1
    chapterRequestId += 1
    if (preloadTimer !== null) clearTimeout(preloadTimer)
    preloadTimer = null
    stopAutoReading()
    stopTTS()
    book.value = nextBook ? { ...nextBook } : null
    chapters.value = []
    content.value = ''
    currentIndex.value = 0
    chapterScrollProgress.value = 0
    preloadedContent.value.clear()
    bookmarks.value = []
    readChapterKeys.value = new Set()
    progressDirty.value = false
    lastServerProgressKey.value = ''
    loading.value = !!nextBook
    chaptersLoading.value = !!nextBook
    loadError.value = ''
    failedChapterIndex = null
    return bookSessionId.value
  }

  const currentChapter = computed(() => chapters.value[currentIndex.value] || null)
  const hasNext = computed(() => currentIndex.value < chapters.value.length - 1)
  const hasPrev = computed(() => currentIndex.value > 0)

  const readingProgress = computed(() => {
    if (chapters.value.length === 0) return '0%'
    const progress = ((currentIndex.value + chapterScrollProgress.value) / chapters.value.length) * 100
    const normalized = Math.max(0, Math.min(100, progress))
    return `${normalized < 10 ? normalized.toFixed(1) : Math.round(normalized)}%`
  })

  /* ─── Reading config ─── */
  const config = reactive<ReadConfig>(loadConfig())

  function saveConfig() {
    localStorage.setItem('readConfig', JSON.stringify(config))
  }

  function updateConfig<K extends keyof ReadConfig>(key: K, value: ReadConfig[K]) {
    config[key] = value
    if (key === 'enablePreload' && !value) {
      preloadedContent.value.clear()
    }
    saveConfig()
  }

  function resetConfig() {
    Object.assign(config, defaultReadConfig())
    saveConfig()
  }

  const chineseConverter = ref<((text: string) => string) | null>(null)
  let chineseLoading: Promise<void> | null = null

  async function ensureChineseConverterLoaded() {
    if (chineseConverter.value || chineseLoading) return chineseLoading || Promise.resolve()
    chineseLoading = import('../utils/chinese.js')
      .then((module) => {
        chineseConverter.value = module.traditionalized
      })
      .catch(() => {
        chineseConverter.value = null
      })
      .finally(() => {
        chineseLoading = null
      })
    return chineseLoading
  }

  /* ─── Theme ─── */
  const themeIndex = ref(parseInt(localStorage.getItem('reader-themeIndex') || '0'))
  const isNight = computed({
    get: () => appStore.theme === 'dark',
    set: (value: boolean) => {
      appStore.setTheme(value ? 'dark' : 'light')
      localStorage.setItem('reader-isNight', String(value))
    },
  })

  const currentTheme = computed(() => {
    if (isNight.value) return themePresets[themePresets.length - 1]
    return themePresets[themeIndex.value] || themePresets[0]
  })

  function setThemeIndex(idx: number) {
    themeIndex.value = idx
    isNight.value = false
    localStorage.setItem('reader-themeIndex', String(idx))
    localStorage.setItem('reader-isNight', 'false')
  }

  function toggleNight() {
    isNight.value = !isNight.value
  }

  /* ─── Chinese Conversion (OpenCC) ─── */
  /* ─── Content Filtering (Replace Rules) ─── */
  function applyReplaceRules(text: string) {
    if (!text) return ''
    let result = text
    const currentBook = book.value

    function matchRuleScope(rule: ReplaceRule) {
      const scope = (rule.scope || '').trim()
      if (!scope || scope === '*') return true
      if (!currentBook) return false

      if (scope.startsWith('source:')) {
        return scope.slice('source:'.length) === currentBook.origin
      }

      if (scope.startsWith('book:')) {
        return scope.slice('book:'.length) === currentBook.bookUrl
      }

      const scopeParts = scope.split(';')
      if (scopeParts[0] !== '*' && scopeParts[0] !== currentBook.name) {
        return false
      }
      return scopeParts.length === 1 || scopeParts[1] === currentBook.bookUrl
    }

    // Sort by order and apply enabled rules
    const enabledRules = [...replaceRules.value]
      .filter(r => r.isEnabled && matchRuleScope(r))
      .sort((a, b) => a.order - b.order)

    for (const rule of enabledRules) {
      try {
        if (rule.isRegex) {
          const re = new RegExp(rule.pattern, 'gm')
          result = result.replace(re, rule.replacement)
        } else {
          result = result.replaceAll(rule.pattern, rule.replacement)
        }
      } catch (e) {
        console.error(`Failed to apply rule: ${rule.name}`, e)
      }
    }
    return result
  }

  function convertContent(text: string) {
    if (!text || config.chineseMode !== 'traditional' || !chineseConverter.value) return text
    return chineseConverter.value(text)
  }

  function processContentForDisplay(text: string) {
    return convertContent(applyReplaceRules(text))
  }

  const displayContent = computed(() => {
    return processContentForDisplay(content.value)
  })

  watch(
    () => config.chineseMode,
    (mode) => {
      if (mode === 'traditional') {
        void ensureChineseConverterLoaded()
      }
    },
    { immediate: true },
  )

  function saveReaderSession() {
    if (!book.value || !chapters.value.length) return
    const payload: PersistedReaderSession = {
      book: book.value,
      chapters: chapters.value,
      currentIndex: currentIndex.value,
      chapterScrollProgress: chapterScrollProgress.value,
      updatedAt: Date.now(),
    }
    localStorage.setItem(READER_SESSION_KEY, JSON.stringify(payload))
  }

  function encodeServerProgress(progress = chapterScrollProgress.value) {
    return Math.max(
      0,
      Math.min(SERVER_PROGRESS_SCALE, Math.round(Math.max(0, Math.min(1, progress)) * SERVER_PROGRESS_SCALE)),
    )
  }

  function decodeServerProgress(position?: number | null) {
    if (typeof position !== 'number' || Number.isNaN(position)) return 0
    const normalized = position > 1 ? position / SERVER_PROGRESS_SCALE : position
    return Math.max(0, Math.min(1, normalized))
  }

  function normalizeProgressTimestamp(value?: number | null) {
    if (typeof value !== 'number' || Number.isNaN(value) || value <= 0) return 0
    return value < 1_000_000_000_000 ? value * 1000 : value
  }

  async function resolveLatestShelfBook(localBook: Book) {
    if (!localBook.bookUrl) return localBook
    const latest = await getShelfBook(localBook.bookUrl).catch(() => null)
    if (!latest) return localBook
    const shelfBook = shelfStore.books.find((item) => item.bookUrl === localBook.bookUrl || item.bookUrl === latest.bookUrl)
    if (shelfBook) {
      Object.assign(shelfBook, latest)
    }
    if (localBook.bookRequestId && localBook.bookRequestId !== latest.bookRequestId) {
      return { ...latest, ...localBook, tocUrl: localBook.tocUrl, tocRequestId: localBook.tocRequestId }
    }
    return latest
  }

  function currentServerProgressPayload(index = currentIndex.value, progress = chapterScrollProgress.value) {
    if (!book.value) return null
    return {
      bookUrl: book.value.bookUrl,
      index,
      position: encodeServerProgress(progress),
    }
  }

  function markProgressDirty() {
    progressDirty.value = true
  }

  function syncLocalBookProgress(progress = chapterScrollProgress.value) {
    if (!book.value) return
    const encodedProgress = encodeServerProgress(progress)
    book.value.durChapterPos = encodedProgress
    const shelfBook = shelfStore.books.find((item) => item.bookUrl === book.value?.bookUrl)
    if (shelfBook) {
      shelfBook.durChapterPos = encodedProgress
    }
  }

  function getPersistedReaderSession(): PersistedReaderSession | null {
    try {
      const raw = localStorage.getItem(READER_SESSION_KEY)
      if (!raw) return null
      return JSON.parse(raw) as PersistedReaderSession
    } catch {
      return null
    }
  }

  async function restorePersistedSession() {
    // 进入阅读页时若已有明确的打开操作，不再恢复上一本书。
    if (book.value || chaptersLoading.value) return false
    const session = getPersistedReaderSession()
    if (!session?.book || !session.chapters?.length) return false

    const sessionId = beginBookSession(session.book)
    let restoredBook = session.book
    let restoredChapters = session.chapters
    let nextIndex = Math.max(0, Math.min(session.currentIndex || 0, restoredChapters.length - 1))
    let nextProgress = session.chapterScrollProgress || 0

    const latestBook = await resolveLatestShelfBook(session.book)
    if (sessionId !== bookSessionId.value) return false
    if (
      latestBook !== session.book
      && normalizeProgressTimestamp(latestBook.durChapterTime) > normalizeProgressTimestamp(session.updatedAt)
    ) {
      restoredBook = latestBook
      restoredChapters = await getChapterList({
        bookUrl: latestBook.bookUrl,
        tocUrl: latestBook.tocUrl || undefined,
        ...(latestBook.bookRequestId && { bookRequestId: latestBook.bookRequestId }),
        ...(latestBook.tocRequestId && { tocRequestId: latestBook.tocRequestId }),
        bookSourceUrl: latestBook.origin,
      }).catch(() => session.chapters)
      if (sessionId !== bookSessionId.value) return false
      nextIndex = Math.max(0, Math.min(restoredChapters.length - 1, latestBook.durChapterIndex || 0))
      nextProgress = decodeServerProgress(latestBook.durChapterPos)
    }

    book.value = restoredBook
    currentIndex.value = nextIndex
    chapters.value = restoredChapters
    chaptersLoading.value = false
    loadReadChapterHistory(restoredBook)

    try {
      const chapterContent = await fetchChapterContent(nextIndex)
      if (sessionId !== bookSessionId.value || chapterContent == null) return false
      setActiveChapterState(nextIndex, chapterContent, nextProgress)
      markChapterAsRead(nextIndex)
      return true
    } catch {
      return false
    } finally {
      if (sessionId === bookSessionId.value) loading.value = false
    }
  }

  function getReadHistoryStorageKey(currentBook?: Book | null) {
    if (!currentBook?.bookUrl) return ''
    return `${READER_READ_HISTORY_PREFIX}${currentBook.bookUrl}`
  }

  function buildReadChapterKey(index: number, chapter?: BookChapter | null, currentBook?: Book | null) {
    if (!currentBook?.bookUrl) return ''
    const sourceKey = currentBook.origin || 'default'
    if (chapter?.url) {
      return `${currentBook.bookUrl}::${sourceKey}::${chapter.url}`
    }
    return `${currentBook.bookUrl}::${sourceKey}::index:${index}`
  }

  function loadReadChapterHistory(currentBook?: Book | null) {
    const storageKey = getReadHistoryStorageKey(currentBook)
    if (!storageKey) {
      readChapterKeys.value = new Set()
      return
    }
    try {
      const raw = localStorage.getItem(storageKey)
      if (!raw) {
        readChapterKeys.value = new Set()
        return
      }
      const parsed = JSON.parse(raw)
      readChapterKeys.value = new Set(Array.isArray(parsed) ? parsed.filter((item) => typeof item === 'string') : [])
    } catch {
      readChapterKeys.value = new Set()
    }
  }

  function persistReadChapterHistory(currentBook?: Book | null) {
    const storageKey = getReadHistoryStorageKey(currentBook)
    if (!storageKey) return
    localStorage.setItem(storageKey, JSON.stringify(Array.from(readChapterKeys.value)))
  }

  function markChapterAsRead(index: number) {
    const key = buildReadChapterKey(index, chapters.value[index], book.value)
    if (!key || readChapterKeys.value.has(key)) return
    const next = new Set(readChapterKeys.value)
    next.add(key)
    readChapterKeys.value = next
    persistReadChapterHistory(book.value)
  }

  function isChapterRead(index: number) {
    return readChapterKeys.value.has(buildReadChapterKey(index, chapters.value[index], book.value))
  }

  /* ─── Auto reading ─── */
  const autoReading = ref(false)
  const autoReadingTimer = ref<number | null>(null)

  function toggleAutoReading() {
    isAutoScrolling.value = !isAutoScrolling.value
    autoReading.value = isAutoScrolling.value
  }

  function stopAutoReading() {
    isAutoScrolling.value = false
    autoReading.value = false
    if (autoReadingTimer.value) {
      clearInterval(autoReadingTimer.value)
      autoReadingTimer.value = null
    }
  }

  /* ─── TTS (Text To Speech) ─── */
  const isSpeaking = ref(false)
  const isSpeechLoading = ref(false)
  const isPaused = ref(false)
  const systemTtsNativeEventsReliable = ref(false)
  const voiceList = ref<SpeechSynthesisVoice[]>([])
  const speechConfig = reactive<SpeechConfig>(loadSpeechConfig())
  const speechProviderLabel = computed(() => '系统语音')
  const speechStopAt = ref(0)
  let speechStopTimer: number | null = null
  let synth: SpeechSynthesis | null = typeof window !== 'undefined' ? window.speechSynthesis : null
  let currentUtterance: SpeechSynthesisUtterance | null = null
  let currentTTSSessionId = 0

  function logTTS(message: string, payload?: unknown) {
    void message
    void payload
  }

  function captureTTSCaller() {
    try {
      const stack = new Error().stack || ''
      return stack
        .split('\n')
        .slice(2, 5)
        .map((line) => line.trim())
        .join(' | ')
    } catch {
      return ''
    }
  }

  function beginTTSSession() {
    currentTTSSessionId += 1
    logTTS('begin session', { sessionId: currentTTSSessionId })
    return currentTTSSessionId
  }

  function isCurrentTTSSession(sessionId: number) {
    return sessionId === currentTTSSessionId
  }

  function saveSpeechConfig() {
    localStorage.setItem('reader-speechConfig', JSON.stringify(speechConfig))
  }

  function fetchVoices() {
    if (!synth) return
    voiceList.value = synth.getVoices().slice().sort((a, b) => {
      const aZh = a.lang.startsWith('zh-')
      const bZh = b.lang.startsWith('zh-')
      if (aZh && !bZh) return -1
      if (!aZh && bZh) return 1
      return a.lang.localeCompare(b.lang)
    })
    if (!speechConfig.voiceName && voiceList.value.length > 0) {
      const zhVoice = voiceList.value.find((v) => v.lang.startsWith('zh-'))
      speechConfig.voiceName = (zhVoice || voiceList.value[0]).name
      saveSpeechConfig()
    }
  }

  function setVoiceName(name: string) {
    speechConfig.voiceName = name
    saveSpeechConfig()
  }

  function setSpeechRate(rate: number) {
    speechConfig.speechRate = rate
    saveSpeechConfig()
  }

  function setSpeechPitch(pitch: number) {
    speechConfig.speechPitch = pitch
    saveSpeechConfig()
  }

  function clearSpeechStopTimer(resetConfig = true) {
    if (speechStopTimer) {
      clearTimeout(speechStopTimer)
      speechStopTimer = null
    }
    speechStopAt.value = 0
    if (resetConfig) {
      speechConfig.stopAfterMinutes = 0
      saveSpeechConfig()
    }
  }

  function setSpeechStopTimer(minutes: number) {
    clearSpeechStopTimer(false)
    const normalized = Math.max(0, Math.min(180, Math.round(minutes)))
    speechConfig.stopAfterMinutes = normalized
    saveSpeechConfig()
    if (!normalized) {
      speechStopAt.value = 0
      return
    }
    speechStopAt.value = Date.now() + normalized * 60 * 1000
    speechStopTimer = window.setTimeout(() => {
      stopTTS()
      clearSpeechStopTimer(false)
      speechConfig.stopAfterMinutes = 0
      saveSpeechConfig()
      appStore.showToast('朗读已按定时设置停止', 'success')
    }, normalized * 60 * 1000)
  }

  function startSystemTTS(rawText: string, options: TTSOptions, sessionId: number) {
    if (!synth) return
    isSpeechLoading.value = false
    if (!voiceList.value.length) {
      fetchVoices()
    }

    const utterance = new SpeechSynthesisUtterance(rawText)
    currentUtterance = utterance
    const safariSpeechFallback = isSafariSpeechFallbackMode() && !systemTtsNativeEventsReliable.value

    const selectedVoice = voiceList.value.find((voice) => voice.name === speechConfig.voiceName)
    utterance.lang = selectedVoice?.lang || 'zh-CN'
    utterance.voice = selectedVoice || null
    utterance.rate = speechConfig.speechRate
    utterance.pitch = speechConfig.speechPitch
    logTTS('system speak queued', {
      sessionId,
      voice: utterance.voice?.name || utterance.lang,
      rate: utterance.rate,
      pitch: utterance.pitch,
      text: rawText.slice(0, 80),
    })

    let completed = false
    let finishWatchdog: number | null = null
    const startedAt = Date.now()
    let lastProgressAt = startedAt
    let sawStart = false
    let sawBoundary = false
    let pausedStartedAt: number | null = null
    let pausedAccumulatedMs = 0

    const clearFinishWatchdog = () => {
      if (finishWatchdog) {
        clearTimeout(finishWatchdog)
        finishWatchdog = null
      }
    }

    const effectiveElapsed = () => {
      const now = Date.now()
      const currentPaused = pausedStartedAt ? now - pausedStartedAt : 0
      return now - startedAt - pausedAccumulatedMs - currentPaused
    }

    const finalizePlayback = (kind: 'end' | 'error' | 'interrupted', event?: SpeechSynthesisErrorEvent) => {
      if (completed) return
      completed = true
      clearFinishWatchdog()
      if (currentUtterance === utterance) {
        currentUtterance = null
      }
      if (!isCurrentTTSSession(sessionId)) return
      isSpeaking.value = false
      isPaused.value = false
      logTTS('system finalize', {
        sessionId,
        kind,
        error: event?.error,
        speaking: synth?.speaking,
        pending: synth?.pending,
      })
      if (kind === 'end') {
        options.onEnd?.()
        return
      }
      if (kind === 'error') {
        options.onError?.(event)
      }
    }

    const forceFinalizeEnd = (reason: string) => {
      logTTS('system watchdog force end', {
        sessionId,
        reason,
        speaking: synth?.speaking,
        pending: synth?.pending,
        elapsed: effectiveElapsed(),
        text: rawText.slice(0, 40),
      })
      finalizePlayback('end')
      window.setTimeout(() => {
        if (!isCurrentTTSSession(sessionId)) return
        try {
          synth?.cancel()
        } catch {
          // ignore platform-specific cancel errors
        }
      }, 0)
    }

    const scheduleFinishWatchdog = () => {
      clearFinishWatchdog()
      const estimatedMs = safariSpeechFallback
        ? Math.max(2400, Math.ceil((rawText.length / Math.max(0.6, speechConfig.speechRate)) * 235))
        : Math.max(2800, Math.ceil((rawText.length / Math.max(0.6, speechConfig.speechRate)) * 280))
      const noStartTimeoutMs = safariSpeechFallback
        ? estimatedMs + Math.max(400, Math.ceil(rawText.length * 22))
        : 0
      const hardTimeoutMs = safariSpeechFallback
        ? estimatedMs + Math.max(1800, Math.ceil(rawText.length * 80))
        : Math.min(120000, estimatedMs + Math.max(4000, Math.ceil(rawText.length * 120)))
      logTTS('system watchdog scheduled', {
        sessionId,
        estimatedMs,
        noStartTimeoutMs,
        hardTimeoutMs,
        safariSpeechFallback,
        text: rawText.slice(0, 40),
      })
      const checkFinish = () => {
        if (completed || !isCurrentTTSSession(sessionId) || currentUtterance !== utterance) return
        if (synth?.paused || isPaused.value) {
          if (pausedStartedAt == null) {
            pausedStartedAt = Date.now()
          }
          lastProgressAt = Date.now()
          finishWatchdog = window.setTimeout(checkFinish, 600)
          return
        }
        if (pausedStartedAt != null) {
          pausedAccumulatedMs += Date.now() - pausedStartedAt
          pausedStartedAt = null
        }
        const elapsed = effectiveElapsed()
        const idleMs = Date.now() - lastProgressAt
        if (!synth?.speaking && !synth?.pending) {
          logTTS('system watchdog finalize end', { sessionId })
          finalizePlayback('end')
          return
        }
        if (sawBoundary && idleMs > 1800 && elapsed > Math.max(2200, estimatedMs * 0.75)) {
          forceFinalizeEnd('boundary-idle')
          return
        }
        if (safariSpeechFallback && !sawStart && elapsed > noStartTimeoutMs) {
          forceFinalizeEnd('no-start-timeout')
          return
        }
        if (elapsed > hardTimeoutMs) {
          forceFinalizeEnd('hard-timeout')
          return
        }
        finishWatchdog = window.setTimeout(checkFinish, 600)
      }
      finishWatchdog = window.setTimeout(checkFinish, safariSpeechFallback ? Math.min(estimatedMs, 1200) : estimatedMs)
    }

    utterance.onstart = () => {
      if (!isCurrentTTSSession(sessionId) || currentUtterance !== utterance) return
      isSpeaking.value = true
      isPaused.value = false
      sawStart = true
      systemTtsNativeEventsReliable.value = true
      lastProgressAt = Date.now()
      logTTS('system onstart', { sessionId, text: rawText.slice(0, 40) })
      options.onStart?.()
    }
    utterance.onboundary = () => {
      if (!isCurrentTTSSession(sessionId) || currentUtterance !== utterance) return
      sawBoundary = true
      lastProgressAt = Date.now()
    }
    utterance.onend = () => {
      logTTS('system onend', { sessionId, text: rawText.slice(0, 40) })
      finalizePlayback('end')
    }
    utterance.onerror = (event) => {
      const interrupted = event.error === 'interrupted' || event.error === 'canceled'
      logTTS('system onerror', { sessionId, error: event.error, interrupted, text: rawText.slice(0, 40) })
      finalizePlayback(interrupted ? 'interrupted' : 'error', event)
    }

    synth.speak(utterance)
    logTTS('system speak invoked', {
      sessionId,
      speaking: synth.speaking,
      pending: synth.pending,
      text: rawText.slice(0, 40),
    })
    scheduleFinishWatchdog()
  }

  function startTTS(text?: string, options: TTSOptions = {}, interruptCurrent = true) {
    const hasActiveSystemSpeech = !!synth && (synth.speaking || synth.pending || !!currentUtterance)

    if (interruptCurrent && (hasActiveSystemSpeech || isSpeaking.value || isSpeechLoading.value)) {
      stopTTS(false)
    }

    const rawText = (text || content.value.replace(/<[^>]+>/g, '')).trim()
    if (!rawText) return

    const sessionId = beginTTSSession()
    logTTS('startTTS', {
      sessionId,
      interruptCurrent,
      text: rawText.slice(0, 80),
    })

    if (
      !interruptCurrent &&
      synth &&
      !synth.speaking &&
      isSafariSpeechFallbackMode() &&
      !systemTtsNativeEventsReliable.value
    ) {
      try {
        logTTS('startTTS cleanup idle system synth', { sessionId })
        synth.cancel()
      } catch {
        // ignore platform-specific cancel errors
      }
    }

    startSystemTTS(rawText, options, sessionId)
  }

  function pauseTTS() {
    if (!synth) return
    if (synth.speaking && !synth.paused) {
      synth.pause()
      isPaused.value = true
    } else if (synth.paused) {
      synth.resume()
      isPaused.value = false
    }
  }

  function stopTTS(resetCallbacks = true) {
    const sessionId = beginTTSSession()
    logTTS('stopTTS', {
      sessionId,
      resetCallbacks,
      caller: captureTTSCaller(),
    })
    if (synth) {
      synth.cancel()
      currentUtterance = null
    }
    isSpeechLoading.value = false
    isSpeaking.value = false
    isPaused.value = false
    if (resetCallbacks) {
      clearSpeechStopTimer()
    }
  }

  /* ─── Book / chapter ops ─── */
  async function loadBook(b: Book) {
    // 在第一次 await 前切换身份并清空正文，避免新阅读页挂载时使用旧书。
    const sessionId = beginBookSession(b)
    try {
      const latestBook = { ...await resolveLatestShelfBook(b) }
      if (sessionId !== bookSessionId.value) return false
      // 离线读过的进度存不到服务端，只在本机的阅读会话里：比服务端的新就用它，
      // 打开章节后会标成待同步，下次自动保存时推到服务端。否则从书架打开会退回服务端的旧进度，
      // 再把旧进度存回去，离线读的那段就丢了。
      const session = getPersistedReaderSession()
      if (
        session?.book?.bookUrl === latestBook.bookUrl
        && normalizeProgressTimestamp(session.updatedAt) > normalizeProgressTimestamp(latestBook.durChapterTime)
      ) {
        latestBook.durChapterIndex = session.currentIndex
        latestBook.durChapterPos = encodeServerProgress(session.chapterScrollProgress || 0)
        latestBook.durChapterTime = session.updatedAt
      }
      book.value = latestBook
      appStore.markBookOpened(latestBook.bookUrl)
      currentIndex.value = latestBook.durChapterIndex || 0
      loadReadChapterHistory(latestBook)
      const nextChapters = await getChapterList({
        bookUrl: latestBook.bookUrl,
        tocUrl: latestBook.tocUrl || undefined,
        ...(latestBook.bookRequestId && { bookRequestId: latestBook.bookRequestId }),
        ...(latestBook.tocRequestId && { tocRequestId: latestBook.tocRequestId }),
        bookSourceUrl: latestBook.origin,
      })
      if (sessionId !== bookSessionId.value) return false
      if (!nextChapters.length) throw new Error('书源未返回目录，请重试或更换书源')
      chapters.value = nextChapters
      currentIndex.value = Math.max(0, Math.min(currentIndex.value, chapters.value.length - 1))
      saveReaderSession()
      return true
    } catch (error) {
      if (sessionId !== bookSessionId.value) return false
      loading.value = false
      loadError.value = `目录加载失败：${error instanceof Error ? error.message : '请稍后重试'}`
      throw error
    } finally {
      if (sessionId === bookSessionId.value) chaptersLoading.value = false
    }
  }

  function setActiveChapterState(index: number, chapterContent: string, progress = 0) {
    loadError.value = ''
    failedChapterIndex = null
    currentIndex.value = index
    content.value = chapterContent
    chapterScrollProgress.value = Math.max(0, Math.min(1, progress))
    if (book.value) {
      book.value.durChapterIndex = index
      book.value.durChapterTitle = chapters.value[index]?.title || book.value.durChapterTitle
      book.value.durChapterTime = Date.now()
      const shelfBook = shelfStore.books.find((item) => item.bookUrl === book.value?.bookUrl)
      if (shelfBook) {
        shelfBook.durChapterIndex = book.value.durChapterIndex
        shelfBook.durChapterTitle = book.value.durChapterTitle
        shelfBook.durChapterTime = book.value.durChapterTime
      }
    }
    syncLocalBookProgress(chapterScrollProgress.value)
    if (book.value) {
      saveRecentReadBook(book.value)
    }
    localStorage.setItem('reader-currentIndex', String(index))
    saveReaderSession()
    markProgressDirty()
  }

  async function persistProgress(index = currentIndex.value, progress = chapterScrollProgress.value) {
    const sessionId = bookSessionId.value
    const payload = currentServerProgressPayload(index, progress)
    if (!payload) return
    await saveBookProgress(payload).then(() => {
      if (sessionId !== bookSessionId.value) return
      progressDirty.value = false
      lastServerProgressKey.value = `${payload.bookUrl}::${payload.index}::${payload.position}`
    }).catch(() => undefined)
  }

  async function flushProgressToServer(force = false) {
    const payload = currentServerProgressPayload()
    if (!payload) return
    const nextKey = `${payload.bookUrl}::${payload.index}::${payload.position}`
    if (!force && !progressDirty.value && lastServerProgressKey.value === nextKey) return
    await persistProgress(payload.index, chapterScrollProgress.value)
  }

  function flushProgressToServerKeepalive(force = false) {
    const payload = currentServerProgressPayload()
    if (!payload || typeof fetch === 'undefined') return
    const nextKey = `${payload.bookUrl}::${payload.index}::${payload.position}`
    if (!force && !progressDirty.value && lastServerProgressKey.value === nextKey) return

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    }
    const token = localStorage.getItem('accessToken')
    if (token) {
      headers.Authorization = token
    }

    void fetch('/reader3/saveBookProgress', {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      keepalive: true,
    }).catch(() => undefined)
    progressDirty.value = false
    lastServerProgressKey.value = nextKey
  }

  async function fetchChapterContent(index: number, forceRefresh = false, verification?: ChapterVerificationOptions) {
    if (!book.value || !chapters.value[index]) return null
    const sessionId = bookSessionId.value
    const currentBook = { ...book.value }
    const chapter = chapters.value[index]
    const isCurrent = () => sessionId === bookSessionId.value && chapters.value[index] === chapter

    if (!forceRefresh && preloadedContent.value.has(index)) {
      return preloadedContent.value.get(index) || null
    }

    const isLocalTxt = isLocalTxtBook(currentBook)
    const useBrowserCache = !isLocalTxt
    const cacheAddress: [string, string, string?] = [currentBook.bookUrl, chapter.url]
    if (chapter.chapterRequestId) cacheAddress.push(chapter.chapterRequestId)
    const browserCached = useBrowserCache
      ? await getBrowserCachedChapter(...cacheAddress).catch(() => null)
      : null
    if (!isCurrent()) return null

    if (!forceRefresh && browserCached?.trim()) {
      return browserCached
    }

    if (!appStore.isOnline && !isLocalTxt) {
      if (browserCached?.trim()) {
        return browserCached
      }
      throw new Error('当前处于离线状态，且该章节未缓存到浏览器')
    }

    let chapterContent = ''
    try {
      const request = {
        bookUrl: currentBook.bookUrl,
        chapterUrl: chapter.url,
        ...(chapter.chapterRequestId && { chapterRequestId: chapter.chapterRequestId }),
        bookSourceUrl: currentBook.origin,
        ...(currentBook.bookRequestId && { bookRequestId: currentBook.bookRequestId }),
        refresh: forceRefresh ? 1 : 0,
      }
      const usesRenderer = !!chapter.chapterRequestId && chapter.chapterRequestId !== 'http'
      chapterContent = verification && usesRenderer
        ? await getBookContent(request, verification)
        : await getBookContent(request)
    } catch (error) {
      if (!isCurrent()) return null
      if (browserCached?.trim()) {
        appStore.showToast('网络请求失败，已切换到本地缓存章节', 'warning')
        return browserCached
      }
      throw error
    }
    if (!isCurrent()) return null

    if (!isLocalTxt && !chapterContent.trim()) throw new Error('书源未返回正文，请重试或更换书源')

    if (useBrowserCache) {
      await setBrowserCachedChapter({
        bookUrl: currentBook.bookUrl,
        chapterUrl: chapter.url,
        ...(chapter.chapterRequestId && { chapterRequestId: chapter.chapterRequestId }),
        chapterTitle: chapter.title,
        content: chapterContent,
      }).catch(() => undefined)
    }

    return isCurrent() ? chapterContent : null
  }

  async function loadChapter(index: number, forceRefresh = false) {
    if (!book.value || !chapters.value[index]) return
    const sessionId = bookSessionId.value
    const requestId = ++chapterRequestId
    const isCurrent = () => sessionId === bookSessionId.value && requestId === chapterRequestId
    const verification = startChapterVerification(isCurrent)

    loading.value = true
    loadError.value = ''
    failedChapterIndex = index
    try {
      const chapterContent = await fetchChapterContent(index, forceRefresh, verification)
      if (!isCurrent() || chapterContent == null) return

      const previousSavedIndex = book.value.durChapterIndex ?? 0
      const previousSavedProgress = decodeServerProgress(book.value.durChapterPos)
      const isOpeningSavedChapter = !forceRefresh && index === previousSavedIndex
      const initialProgress = isOpeningSavedChapter ? previousSavedProgress : 0

      setActiveChapterState(index, chapterContent, initialProgress)
      markChapterAsRead(index)
      appStore.markChapterRead(book.value.bookUrl, index, chapters.value.length)

      if (!isOpeningSavedChapter) {
        await persistProgress(index, 0)
      }

      if (isCurrent() && config.enablePreload) {
        if (preloadTimer !== null) clearTimeout(preloadTimer)
        preloadTimer = setTimeout(() => {
          preloadTimer = null
          if (isCurrent()) void preloadAroundChapter(index)
        }, forceRefresh ? 1500 : 1000)
      }
    } catch (error) {
      if (isCurrent()) {
        loadError.value = `正文加载失败：${error instanceof Error ? error.message : '请稍后重试'}`
        throw error
      }
    } finally {
      if (isCurrent()) {
        closeChapterVerification()
        loading.value = false
      }
    }
  }

  async function retryLoad() {
    if (!book.value || loading.value || chaptersLoading.value) return
    try {
      if (!chapters.value.length) {
        if (!await loadBook({ ...book.value })) return
      }
      await loadChapter(failedChapterIndex ?? currentIndex.value)
    } catch {
      // The active load exposes its error in the reader; allow another manual retry.
    }
  }

  async function preloadAroundChapter(index: number) {
    if (!book.value || !config.enablePreload) return
    const sessionId = bookSessionId.value
    const targets = [index + 1, index + 2, index - 1]
      .filter((target, pos, list) => target >= 0 && target < chapters.value.length && list.indexOf(target) === pos)
    for (const target of targets) {
      if (sessionId !== bookSessionId.value) return
      await preloadNextChapter(target)
    }
  }

  async function preloadNextChapter(index: number) {
    if (!book.value || !config.enablePreload || index >= chapters.value.length || preloadedContent.value.has(index)) return
    const sessionId = bookSessionId.value
    const chapter = chapters.value[index]
    
    // Keep max 3 preloaded chapters
    if (preloadedContent.value.size > 3) {
      const firstKey = preloadedContent.value.keys().next().value
      if (firstKey !== undefined) preloadedContent.value.delete(firstKey)
    }

    try {
      const res = await fetchChapterContent(index)
      if (!res || sessionId !== bookSessionId.value || chapters.value[index] !== chapter || !config.enablePreload) return
      preloadedContent.value.set(index, res)
    } catch { /* ignore */ }
  }

  function normalizeChapterTitle(title?: string) {
    return (title || '')
      .replace(/\s+/g, '')
      .replace(/[^\p{L}\p{N}]/gu, '')
      .toLowerCase()
  }

  function resolveChapterIndexByTitle(list: BookChapter[], targetTitle?: string, fallbackIndex = 0) {
    if (!list.length) return 0
    const normalizedTarget = normalizeChapterTitle(targetTitle)
    if (!normalizedTarget) {
      return Math.max(0, Math.min(list.length - 1, fallbackIndex))
    }

    const exactIndex = list.findIndex((chapter) => normalizeChapterTitle(chapter.title) === normalizedTarget)
    if (exactIndex >= 0) return exactIndex

    const partialIndex = list.findIndex((chapter) => {
      const title = normalizeChapterTitle(chapter.title)
      return title.includes(normalizedTarget) || normalizedTarget.includes(title)
    })
    if (partialIndex >= 0) return partialIndex

    return Math.max(0, Math.min(list.length - 1, fallbackIndex))
  }

  /* ─── Switch Source ─── */
  async function switchSource(newUrl: string, sourceUrl: string, bookRequestId?: string) {
    if (!book.value) return
    let sessionId = bookSessionId.value
    const previousChapterTitle = currentChapter.value?.title || book.value.durChapterTitle
    const previousIndex = currentIndex.value
    const previousProgress = chapterScrollProgress.value
    loading.value = true
    try {
      const updatedBook = await apiSetBookSource({
        bookUrl: book.value.bookUrl,
        newUrl,
        bookSourceUrl: sourceUrl,
        ...(bookRequestId && { bookRequestId }),
      })
      if (sessionId !== bookSessionId.value || !updatedBook) return null

      const opening = loadBook(updatedBook)
      sessionId = bookSessionId.value
      if (!await opening) return null
      const targetIndex = resolveChapterIndexByTitle(
        chapters.value,
        previousChapterTitle,
        typeof updatedBook.durChapterIndex === 'number' ? updatedBook.durChapterIndex : previousIndex,
      )
      await loadChapter(targetIndex)
      if (sessionId !== bookSessionId.value) return null
      setChapterScrollProgress(previousProgress)
      await shelfStore.fetchBooks().catch(() => undefined)
      return updatedBook
    } catch (error) {
      if (sessionId === bookSessionId.value) throw error
      return null
    } finally {
      if (sessionId === bookSessionId.value) loading.value = false
    }
  }

  async function refreshContent() {
    if (!book.value || !chapters.value[currentIndex.value]) return
    const sessionId = bookSessionId.value
    const requestId = ++chapterRequestId
    const index = currentIndex.value
    const isCurrent = () => sessionId === bookSessionId.value && requestId === chapterRequestId
    const verification = startChapterVerification(isCurrent)
    loading.value = true
    try {
      const chapterContent = await fetchChapterContent(index, true, verification)
      if (!isCurrent() || chapterContent == null) return
      setActiveChapterState(index, chapterContent, chapterScrollProgress.value)
      void preloadAroundChapter(index)
    } catch (error) {
      if (isCurrent()) throw error
    } finally {
      if (isCurrent()) {
        closeChapterVerification()
        loading.value = false
      }
    }
  }

  async function refreshChapters() {
    if (!book.value) return
    const sessionId = bookSessionId.value
    chaptersLoading.value = true
    try {
      preloadedContent.value.clear()
      const nextChapters = await getChapterList({
        bookUrl: book.value.bookUrl,
        bookSourceUrl: book.value.origin,
        ...(book.value.bookRequestId && { bookRequestId: book.value.bookRequestId }),
        ...(book.value.tocRequestId && { tocUrl: book.value.tocUrl, tocRequestId: book.value.tocRequestId }),
        refresh: 1,
      })
      if (sessionId !== bookSessionId.value) return
      preloadedContent.value.clear()
      chapters.value = nextChapters
      const targetIndex = Math.max(0, Math.min(chapters.value.length - 1, currentIndex.value))
      if (chapters.value[targetIndex]) {
        await loadChapter(targetIndex, true)
      }
    } catch (error) {
      if (sessionId === bookSessionId.value) throw error
    } finally {
      if (sessionId === bookSessionId.value) chaptersLoading.value = false
    }
  }

  function setChapterScrollProgress(value: number) {
    chapterScrollProgress.value = Math.max(0, Math.min(1, value))
    syncLocalBookProgress(chapterScrollProgress.value)
    saveReaderSession()
    markProgressDirty()
  }

  async function nextChapter() {
    if (hasNext.value) {
      await loadChapter(currentIndex.value + 1)
    }
  }

  async function prevChapter() {
    if (hasPrev.value) {
      await loadChapter(currentIndex.value - 1)
    }
  }

  /* ─── Replace Rules ─── */
  async function fetchReplaceRules() {
    try {
      replaceRules.value = await getReplaceRules()
    } catch { /* ignore */ }
  }

  /* ─── Bookmarks ─── */
  async function fetchBookmarks() {
    try {
      const all = await getBookmarks()
      // Filter for current book
      if (book.value) {
        bookmarks.value = all.filter(b => b.bookName === book.value?.name && b.bookAuthor === book.value?.author)
      } else {
        bookmarks.value = all
      }
    } catch { /* ignore */ }
  }

  async function addBookmark(pos: number = 0, snippet: string = '') {
    if (!book.value || !currentChapter.value) return
    const b: Bookmark = {
      bookName: book.value.name,
      bookAuthor: book.value.author,
      chapterIndex: currentIndex.value,
      chapterName: currentChapter.value.title,
      chapterPos: pos,
      bookText: snippet || content.value.slice(0, 50).replace(/<[^>]+>/g, ''),
      time: Date.now(),
      content: '',
    }
    await saveBookmark(b)
    await fetchBookmarks()
  }

  async function removeBookmark(b: Bookmark) {
    await apiDeleteBookmark(b)
    await fetchBookmarks()
  }

  async function removeBookmarks(items: Bookmark[]) {
    if (!items.length) return
    await apiDeleteBookmarks(items)
    await fetchBookmarks()
  }

  function clear() {
    beginBookSession(null)
  }

  /* ─── Panel visibility ─── */
  const activePanel = ref<ReaderPanel>(null)
  const panelParent = ref<ReaderPanel>(null)

  function openPanel(panel: ReaderPanel, parent: ReaderPanel = null) {
    activePanel.value = panel
    panelParent.value = parent
  }

  function togglePanel(panel: ReaderPanel, parent: ReaderPanel = null) {
    if (activePanel.value === panel) {
      closePanel()
      return
    }
    openPanel(panel, parent)
  }

  function backPanel() {
    if (panelParent.value) {
      activePanel.value = panelParent.value
      panelParent.value = null
      return
    }
    activePanel.value = null
  }

  function closePanel() {
    activePanel.value = null
    panelParent.value = null
  }

  return {
    book, bookSessionId, chapters, currentIndex, content, loading, chaptersLoading, loadError, retryLoad,
    chapterVerification, closeChapterVerification,
    currentChapter, hasNext, hasPrev, readingProgress,
      loadBook, loadChapter, fetchChapterContent, setActiveChapterState, refreshContent, nextChapter, prevChapter, clear,
      chapterScrollProgress, setChapterScrollProgress,
      getPersistedReaderSession, restorePersistedSession,
      persistProgress, flushProgressToServer, flushProgressToServerKeepalive,
      config, updateConfig, resetConfig, saveConfig,
    themeIndex, isNight, currentTheme, setThemeIndex, toggleNight,
    autoReading, autoReadingTimer, toggleAutoReading, stopAutoReading,
    activePanel, openPanel, togglePanel, backPanel, closePanel,
    bookmarks, fetchBookmarks, addBookmark, removeBookmark, removeBookmarks,
    readChapterKeys, isChapterRead, markChapterAsRead,
    replaceRules, fetchReplaceRules,
    switchSource, preloadNextChapter, preloadAroundChapter,
    refreshChapters,
    isSpeaking, isSpeechLoading, isPaused, startTTS, pauseTTS, stopTTS,
    voiceList, speechConfig, speechStopAt, speechProviderLabel,
    systemTtsNativeEventsReliable,
    fetchVoices, setVoiceName, setSpeechRate, setSpeechPitch, setSpeechStopTimer, clearSpeechStopTimer,
    displayContent, processContentForDisplay,
    isAutoScrolling,
  }
})

import { afterEach, expect, it, vi } from 'vitest'
import { enableAutoUnmount, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { nextTick } from 'vue'
import { useBookshelfStore } from '../stores/bookshelf'
import { useSourceStore } from '../stores/source'
import AppTopBar from './AppTopBar.vue'
import SearchResults from './SearchResults.vue'

vi.mock('vue-router', () => ({ useRouter: () => ({}), useRoute: () => ({ path: '/' }) }))

class SearchStream extends EventTarget {
  static opened: SearchStream[] = []
  params: URLSearchParams
  closed = false
  onmessage: ((event: MessageEvent) => void) | null = null
  onerror: (() => void) | null = null

  constructor(url: string) {
    super()
    this.params = new URL(url, 'http://localhost').searchParams
    SearchStream.opened.push(this)
  }

  close() { this.closed = true }

  send(type: string, data: object = {}) {
    const event = new MessageEvent(type, { data: JSON.stringify(data) })
    if (type === 'message') this.onmessage?.(event)
    else this.dispatchEvent(event)
  }
}

const keyword = '三国演义'
const source = 'https://one.invalid'
const other = 'https://two.invalid'
const book = { origin: source, name: keyword, bookUrl: source + '/1' }
const warning = { errorMsg: 'Fixture：GBK 表单编码冲突' }
const current = () => SearchStream.opened.at(-1)!

enableAutoUnmount(afterEach)
afterEach(() => {
  vi.unstubAllGlobals()
  localStorage.clear()
  SearchStream.opened = []
})

async function setup(initial: 'source' | 'group' = 'source') {
  vi.stubGlobal('EventSource', SearchStream)
  const pinia = createPinia()
  setActivePinia(pinia)
  const store = useBookshelfStore()
  useSourceStore().sources = [
    { bookSourceName: 'Fixture', bookSourceUrl: source, bookSourceGroup: 'A', customOrder: 1 },
    { bookSourceName: 'Other', bookSourceUrl: other, bookSourceGroup: 'B', customOrder: 2 },
  ]
  store.searchScope = initial
  store.persistSearchPreferences()
  const global = { plugins: [pinia], stubs: { BookGrid: true, BookDetailModal: true } }
  const bar = mount(AppTopBar, { global })
  const submit = async (text = keyword) => {
    await bar.get('input').setValue(text)
    await bar.get('form').trigger('submit')
    await nextTick()
  }
  await submit()
  const view = mount(SearchResults, { global })
  await nextTick()
  expect(SearchStream.opened).toHaveLength(1)
  return { store, submit, view }
}

it.each(['all', 'group', 'source'] as const)(
  'keeps the same active stream and partial state after switching to %s',
  async target => {
    const { store, submit, view } = await setup(target === 'source' ? 'group' : 'source')
    const first = current()
    first.send('source_failure', warning)
    first.send('end')
    await nextTick()
    await view.findAll('.filter-tab')[['all', 'group', 'source'].indexOf(target)]!.trigger('click')
    await nextTick()

    const active = current()
    expect(SearchStream.opened).toHaveLength(2)
    expect(active.params.get('bookSourceGroup')).toBe(target === 'group' ? 'A' : null)
    expect(active.params.get('bookSourceUrl')).toBe(target === 'source' ? source : null)
    active.send('source_failure', warning)
    active.send('message', { data: [book] })
    await submit('  ' + keyword + '  ')
    expect(current()).toBe(active)
    expect(active.closed).toBe(false)
    expect(store.isSearching).toBe(true)
    expect(store.searchResults).toEqual([book])
    expect(view.text()).toContain(warning.errorMsg)

    active.send('end')
    await nextTick()
    await submit()
    expect(SearchStream.opened).toHaveLength(3)
    expect(current()).not.toBe(active)
    expect(view.text()).not.toContain(warning.errorMsg)
    expect(store.searchResults).toEqual([])
  },
)

it.each(['source', 'group'] as const)('replaces a changed %s filter or keyword once and ignores stale events', async scope => {
  const { store, submit, view } = await setup(scope)
  const first = current()
  await view.get('select').setValue(scope === 'group' ? 'B' : other)
  await nextTick()
  expect(first.closed).toBe(true)
  expect(SearchStream.opened).toHaveLength(2)
  const filtered = current()
  expect(filtered.params.get(scope === 'group' ? 'bookSourceGroup' : 'bookSourceUrl')).toBe(scope === 'group' ? 'B' : other)
  await submit('西游记')
  expect(SearchStream.opened).toHaveLength(3)
  expect(current().params.get('key')).toBe('西游记')
  expect(filtered.closed).toBe(true)
  filtered.send('message', { data: [book] })
  filtered.send('source_failure', warning)
  filtered.send('end')
  filtered.onerror?.()
  await nextTick()
  expect(store.searchResults).toEqual([])
  expect(view.find('[role=status]').exists()).toBe(false)
  expect(store.isSearching).toBe(true)
  expect(current().closed).toBe(false)
})

it('resolves an invalid selection before comparing the query, retries failure and caches a true miss', async () => {
  const { store, submit, view } = await setup()
  const active = current()
  store.searchSourceUrl = 'https://missing.invalid'
  await nextTick()
  expect(store.searchSourceUrl).toBe(source)
  expect(current()).toBe(active)
  active.send('source_failure', warning)
  active.send('end')
  await nextTick()
  expect(view.text()).toContain(warning.errorMsg)
  await submit()
  expect(SearchStream.opened).toHaveLength(2)
  expect(view.text()).not.toContain(warning.errorMsg)
  current().send('end')
  await nextTick()
  await submit()
  expect(SearchStream.opened).toHaveLength(2)
  expect(store.isSearching).toBe(false)
})

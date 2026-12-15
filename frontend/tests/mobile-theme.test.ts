import { readFileSync } from 'node:fs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { mount } from '@vue/test-utils'
import { createMemoryHistory, createRouter } from 'vue-router'
import { nextTick } from 'vue'
import App from '../src/App.vue'
import { useAppStore } from '../src/stores/app'
import { themePresets, useReaderStore } from '../src/stores/reader'
import { readTheme } from '../src/utils/systemUi'

const html = readFileSync('index.html', 'utf8')
const css = readFileSync('src/styles/variables.css', 'utf8')
const headers = [...css.matchAll(/--color-bg-elevated:\s*([^;]+);/g)].map(m => m[1])
const hint = () => document.querySelector<HTMLMetaElement>('meta[name=theme-color]')!

describe('mobile appearance', () => {
  beforeEach(() => {
    localStorage.clear()
    setActivePinia(createPinia())
    document.head.innerHTML = html.match(/<meta name="(theme-color|msapplication-navbutton-color|color-scheme)"[^>]*>/g)!.join('')
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    document.head.innerHTML = ''
    document.documentElement.removeAttribute('style')
    document.documentElement.removeAttribute('data-theme')
  })

  it('binds the neutral installation and startup colors to the actual header tokens', () => {
    const manifest = JSON.parse(readFileSync('public/site.webmanifest', 'utf8'))
    expect(headers).toEqual(['#ffffff', '#1e1e1e'])
    expect([manifest.theme_color, manifest.background_color, hint().content]).toEqual(Array(3).fill(headers[0]))
    const link = html.match(/rel="manifest" href="([^"]+)"/)![1]
    expect(readFileSync('public/sw.js', 'utf8')).toContain(link)
    for (const file of [html, readFileSync('public/offline.html', 'utf8')]) {
      expect(file.match(/<meta name="theme-color"/g)).toHaveLength(1)
      for (const token of headers) expect(file).toContain(token)
    }
  })

  it('uses saved choice, legacy night, then light even with unavailable storage', () => {
    expect(readTheme()).toBe('light')
    localStorage.setItem('reader-isNight', 'true')
    localStorage.setItem('theme', 'invalid')
    expect(readTheme()).toBe('dark')
    localStorage.setItem('theme', 'light')
    expect(readTheme()).toBe('light')
    const fail = () => { throw new Error('storage blocked') }
    vi.stubGlobal('localStorage', { getItem: fail, setItem: fail })
    const app = useAppStore()
    expect(app.theme).toBe('light')
    app.toggleTheme()
    expect(useReaderStore().isNight).toBe(true)
  })

  it('keeps one live hint across route changes, arbitrary body colors and resume', async () => {
    const original = hint()
    const app = useAppStore()
    vi.spyOn(app, 'fetchUserInfo').mockResolvedValue()
    const reader = useReaderStore()
    const component = { template: '<div />' }
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [{ path: '/', name: 'home', component }, { path: '/reader', name: 'reader', component }],
    })
    await router.push('/')
    const wrapper = mount(App, { shallow: true, global: { plugins: [router] } })
    const custom = { name: 'custom', body: '#235174', content: '#96d1ed', popup: '#223344', fontColor: '#fff' }
    themePresets.splice(1, 0, custom)
    try {
      expect(hint().content).toBe(headers[0])
      await router.push('/reader')
      reader.setThemeIndex(1)
      await nextTick()
      expect(hint().content).toBe(custom.body)
      expect(document.documentElement.style.getPropertyValue('--reader-body')).toBe(custom.body)
      reader.setThemeIndex(2)
      reader.toggleNight()
      await nextTick()
      expect(hint().content).toBe(themePresets.at(-1)!.body)
      await router.push('/')
      await nextTick()
      expect(hint().content).toBe(headers[1])
      expect(document.documentElement.style.getPropertyValue('--reader-body')).toBe('')
      hint().content = custom.body
      document.dispatchEvent(new Event('visibilitychange'))
      expect(hint().content).toBe(headers[1])
      app.toggleTheme()
      await nextTick()
      expect(hint().content).toBe(headers[0])
      expect(document.querySelectorAll('meta[name=theme-color]')).toHaveLength(1)
      expect(hint()).toBe(original)
    } finally {
      themePresets.splice(1, 1)
      wrapper.unmount()
    }
  })
})

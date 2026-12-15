export type SystemThemeMode = 'light' | 'dark'

export function readPreference(key: string) {
  try {
    return localStorage.getItem(key)
  } catch {
    return null
  }
}

export function savePreference(key: string, value: string) {
  try {
    localStorage.setItem(key, value)
  } catch { /* Keep the in-memory appearance when storage is disabled or full. */ }
}

export function readTheme(): SystemThemeMode {
  const saved = readPreference('theme')
  if (saved === 'light' || saved === 'dark') return saved
  return readPreference('reader-isNight') === 'true' ? 'dark' : 'light'
}

function updateMeta(name: string, content: string) {
  const meta = document.querySelector<HTMLMetaElement>(`meta[name="${name}"]`)
  if (meta && meta.content !== content) meta.content = content
}

// A dark reader surface can be selected without enabling global night mode.
function readerScheme(root: HTMLElement, fallback: SystemThemeMode): SystemThemeMode {
  const rgb = getComputedStyle(root).backgroundColor.match(/^rgb\((\d+),\s*(\d+),\s*(\d+)\)$/)
  if (!rgb) return fallback
  const [, r, g, b] = rgb.map(Number)
  return (299 * r + 587 * g + 114 * b) < 128000 ? 'dark' : 'light'
}

export function applySystemTheme(mode: SystemThemeMode, readerBody?: string) {
  const root = document.documentElement
  root.dataset.theme = mode
  const color = readerBody || getComputedStyle(root).getPropertyValue('--color-bg-elevated').trim()
    || (mode === 'dark' ? '#1e1e1e' : '#ffffff')

  if (readerBody) root.style.setProperty('--reader-body', readerBody)
  else root.style.removeProperty('--reader-body')
  root.style.backgroundColor = color
  const scheme = readerBody ? readerScheme(root, mode) : mode
  root.style.colorScheme = scheme
  updateMeta('theme-color', color)
  updateMeta('msapplication-navbutton-color', color)
  updateMeta('color-scheme', scheme)
}

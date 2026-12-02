import JSON5 from 'json5'
import type { BookSource } from '../types'

export const sourceTypes = ['Standard', 'JavaScript', 'WebView'] as const
type SourceType = typeof sourceTypes[number]
export type SourceTypeFilter = '' | SourceType

const typeAliases: Record<SourceType, string[]> = {
  Standard: ['standard', '普通'],
  JavaScript: ['javascript', 'js'],
  WebView: ['webview', 'web'],
}

// Keep these fields aligned with the parser and crawler. In particular, webJs
// is renderer-side code, and comments, names and unknown keys are metadata.
const listingRules = 'bookList name author intro kind lastChapter updateTime wordCount'
const ruleFields = {
  ruleSearch: listingRules + ' bookUrl coverUrl',
  ruleExplore: listingRules + ' bookUrl coverUrl',
  ruleBookInfo: 'init name author intro kind lastChapter updateTime wordCount coverUrl tocUrl canReName downloadUrls',
  ruleToc: 'init chapterList chapterName chapterUrl isVolume isVip isPay updateTime nextTocUrl',
  ruleContent: 'content title nextContentUrl',
}
const urlFields = new Set('bookUrl coverUrl tocUrl downloadUrls chapterUrl nextTocUrl nextContentUrl'.split(' '))
const template = /\{\{([\s\S]*?)\}\}/g

function readObject(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

function parseRuleObject(value: unknown): Record<string, unknown> {
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value)
    } catch {
      return {}
    }
  }
  return readObject(value)
}

function hasInlineScript(rule: string) {
  return Array.from(rule.matchAll(template)).some(([, expression]) => {
    const code = expression.trim()
    return code && !/^(?:key|page|@get:\{[^}]*\}?)$/.test(code) && !/^\$(?:[.\[]|$)/.test(code)
  })
}

function hasUrlScript(rule: string) {
  return /@js:|<js>[\s\S]*?<\/js>/i.test(rule) || hasInlineScript(rule)
}

function hasRuleScript(rule: string) {
  return /^\s*js:/i.test(rule) || hasUrlScript(rule)
}

function nonblank(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

function readUrlOptions(text: string): Record<string, unknown> | undefined {
  try {
    return readObject(JSON5.parse(text))
  } catch {
    // The URL analyzer retries with literal controls escaped inside JSON strings.
    const escaped = text.replace(/"(?:\\[\s\S]|[^"\\])*"/g, (quoted) =>
      quoted.replace(/\\[\s\S]|[\x00-\x1f]/g, (token) =>
        token.length === 1 ? JSON.stringify(token).slice(1, -1) : token,
      ),
    )
    if (escaped !== text) {
      try {
        return readObject(JSON5.parse(escaped))
      } catch {
        return undefined
      }
    }
  }
}

function readUrlLiteral(expression: string): string | undefined {
  const quoted = /^("(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*')$/.exec(expression)
  if (quoted) {
    try {
      return JSON5.parse(quoted[1]!)
    } catch {
      return undefined
    }
  }
  // An unescaped template literal without substitutions already holds the URL.
  return /^\x60((?:[^`\\$]|\$(?!\{))*)\x60$/.exec(expression)?.[1]
}

function inspectUrl(input: string, inRule = false) {
  const dynamic = '__reader_next_dynamic_value__'
  const optionBoundary = /,\s*\{(?!\{)/.exec(input)
  const stage = /<js>([\s\S]*?)<\/js>|@js:([\s\S]*)/i.exec(input)
  let rule = input
  let explicitScript = false
  if (stage && (!optionBoundary || stage.index < optionBoundary.index)) {
    explicitScript = true
    const expression = (stage[1] ?? stage[2] ?? '').trim().replace(/^return[ \t]+/, '').replace(/;$/, '').trim()
    const literal = readUrlLiteral(expression)
    const suffix = stage[1] === undefined ? '' : input.slice(stage.index + stage[0].length).trim()
    if ((literal === undefined && !suffix) || /<js>|@js:/i.test(suffix)) {
      return { javascript: true, webView: false }
    }
    // A paired stage can leave the URL dynamic while the suffix fixes its options.
    rule = suffix ? suffix.replaceAll('@result', () => literal ?? dynamic) : literal ?? input
  }
  const inline = /^\s*\{\{([\s\S]*)\}\}\s*$/.exec(rule)
  const inlineLiteral = inline ? readUrlLiteral(inline[1]!.trim()) : undefined
  rule = inlineLiteral ?? rule
  const staticScript = explicitScript || inlineLiteral !== undefined
  const hasScript = inRule ? hasRuleScript : hasUrlScript

  // Replace inline expressions before parsing the options, just as the URL
  // analyzer does. A dynamic webView value has no statically known truth value.
  const substituted = rule.replace(template, dynamic)
  const boundary = /,\s*(?=\{)/.exec(substituted)
  if (!boundary) return { javascript: staticScript || hasScript(rule), webView: false }

  const optionsStart = boundary.index + boundary[0].length
  const optionsText = substituted.slice(optionsStart)
    .replace(new RegExp('(:\\s*)' + dynamic + '(?=\\s*[,}])', 'g'), '$1null')
  const options = readUrlOptions(optionsText)
  const webView = options?.webView
  const enabled = typeof webView === 'string'
    ? !!webView.trim() && !/^(?:false)$/i.test(webView.trim()) && !webView.includes(dynamic)
    : webView != null && webView !== false

  // Use the original prefix so expressions and script stages are still visible.
  const originalBoundary = /,\s*(?=\{(?!\{))/.exec(rule)
  return {
    javascript: staticScript
      || hasScript(originalBoundary ? rule.slice(0, originalBoundary.index) : rule)
      || nonblank(options?.js) || hasInlineScript(rule),
    webView: enabled,
  }
}

export function classifyBookSource(source?: BookSource): SourceType[] {
  if (!source) return []
  const fields = source as unknown as Record<string, unknown>
  let javascript = ['jsLib', 'loginCheckJs'].some((key) => nonblank(fields[key]))
    || (nonblank(source.header) && /^\s*(?:@js:|<js>)/.test(source.header))
  let webView = false
  function inspectRequest(value: unknown, inRule = false) {
    if (!nonblank(value)) return
    const capabilities = inspectUrl(value, inRule)
    javascript ||= capabilities.javascript
    webView ||= capabilities.webView
  }

  inspectRequest(fields.searchUrl ?? fields.ruleSearchUrl)
  inspectRequest(fields.loginUrl)
  const explore = fields.exploreUrl ?? fields.ruleFindUrl
  if (nonblank(explore)) {
    if (/^\s*(?:@js:|<js>)/.test(explore)) {
      inspectRequest(explore)
    } else if (/^\s*\[/.test(explore)) {
      try {
        const normalized = explore.replace(/"(?:\\.|[^"\\])*"|<|>/g, (token) =>
          token === '<' ? '{' : token === '>' ? '}' : token,
        )
        const entries: unknown = JSON.parse(normalized)
        if (Array.isArray(entries)) entries.forEach((entry) => {
          const kind = readObject(entry)
          if (nonblank(kind.title)) inspectRequest(kind.url)
        })
      } catch {
        // Malformed discovery JSON contains no usable request.
      }
    } else {
      for (const entry of explore.split(/\r?\n|&&/)) {
        const separator = entry.indexOf('::')
        if (separator > 0 && entry.slice(0, separator).trim()) inspectRequest(entry.slice(separator + 2))
      }
    }
  }
  for (const [section, keys] of Object.entries(ruleFields)) {
    const rules = parseRuleObject(fields[section])
    for (const key of keys.split(' ')) {
      const value = rules[key]
      if (urlFields.has(key)) inspectRequest(value, true)
      else if (nonblank(value)) javascript ||= hasRuleScript(value)
    }
    if (section === 'ruleToc') javascript ||= nonblank(rules.preUpdateJs) || nonblank(rules.formatJs)
  }

  const labels: SourceType[] = []
  if (javascript) labels.push('JavaScript')
  if (webView) labels.push('WebView')
  return labels.length ? labels : ['Standard']
}

export function matchesSourceType(labels: readonly SourceType[], type: SourceTypeFilter) {
  return !type || labels.includes(type)
}

export function matchesSourceText(source: BookSource | undefined, labels: readonly SourceType[], query: string, includeGroup = false) {
  const needle = query.trim().toLowerCase()
  if (!needle) return true
  const fields = [source?.bookSourceName, source?.bookSourceUrl, includeGroup ? source?.bookSourceGroup : undefined]
  return fields.some((value) => typeof value === 'string' && value.toLowerCase().includes(needle))
    || labels.some((label) => label.toLowerCase().includes(needle) || typeAliases[label].includes(needle))
}

import { describe, expect, it } from 'vitest'
import type { BookSource } from '../types'
import { filterBookSources } from './sourceSelection'
import { classifyBookSource } from './sourceCapabilities'

const base = { bookSourceName: 'Fixture', bookSourceUrl: 'https://fixture.invalid' }

describe('static book source capabilities', () => {
  it.each([
    [{ searchUrl: '/?q={{key}}&p={{page}}', ruleSearch: { name: '@json:$.title', bookUrl: '/{{$.id}}' } }, ['Standard']],
    [{ bookSourceName: '@js: name', bookSourceGroup: '<js>group</js>', ruleContent: { unsupported: '@js: unknown' }, searchUrl: '/,{"webView":false,"body":"@js: literal"}' }, ['Standard']],
    [{ searchUrl: '/,{webView: " FaLSe ", webViewDelayTime: 20, webJs: "document.title"}' }, ['Standard']],
    [{ searchUrl: '/,{webView: null}' }, ['Standard']],
    [{ searchUrl: '/,{webView: "  "}' }, ['Standard']],
    [{ searchUrl: '/,{webView: 0, webJs: "document.title",}' }, ['WebView']],
    [{ ruleToc: { chapterUrl: '$.url,{"webView":true}' }, ruleContent: { webJs: '@js: browser only' } }, ['WebView']],
    [{ searchUrl: '/,{"webView":{{result.enabled}},"headers":{"webView":true}}' }, ['JavaScript']],
    [{ searchUrl: `<js>return '/,{webView:true}'</js>` }, ['JavaScript', 'WebView']],
    [{ searchUrl: `{{ '/,{webView:true}' }}` }, ['JavaScript', 'WebView']],
    [{ searchUrl: '/?q={{key.trim()}},{webView:true,js:"result"}' }, ['JavaScript', 'WebView']],
    [{ searchUrl: '/,{js:"result"}' }, ['JavaScript']],
    [{ searchUrl: '/,{"webView":true,"body":"line 1\nline 2"}' }, ['WebView']],
    [{ searchUrl: '{{ "/,{\\"webView\\":true}" }}' }, ['JavaScript', 'WebView']],
    [{ searchUrl: '{{ "/,{\\"webView\\":" + result + "}" }}' }, ['JavaScript']],
    [{ searchUrl: 'js: result' }, ['Standard']],
    [{ searchUrl: '@js: result' }, ['JavaScript']],
    [{ searchUrl: '<js>result</js>' }, ['JavaScript']],
    [{ searchUrl: '<js>"/,{\\"webView\\":true}"</js>' }, ['JavaScript', 'WebView']],
    [{ searchUrl: '@js: "/,{\\"webView\\":true}"' }, ['JavaScript', 'WebView']],
    [{ searchUrl: '<js>"/,{\\"webView\\":true}" + result</js>' }, ['JavaScript']],
    [{ searchUrl: '@js: result || "/,{\\"webView\\":true}"' }, ['JavaScript']],
    [{ searchUrl: '<js>baseUrl + "/books"</js>@result,{"webView":true}' }, ['JavaScript', 'WebView']],
    [{ searchUrl: '<js>key</js>/books,{"webView":true}' }, ['JavaScript', 'WebView']],
    [{ searchUrl: '<js>key</js>@result' }, ['JavaScript']],
    [{ searchUrl: '<js>key</js>/books,{"webView":@result}' }, ['JavaScript']],
    [{ searchUrl: '<js>key</js>/books,{"webView":"@result"}' }, ['JavaScript']],
    [{ searchUrl: '<js>key</js>@result,{"webView":false}' }, ['JavaScript']],
    [{ searchUrl: '/,{"body":"<js>ignored</js>","webView":true}' }, ['WebView']],
    [{ ruleSearch: { name: 'js: result', bookUrl: 'js: result' } }, ['JavaScript']],
    [{ header: '@js: getHeaders()' }, ['JavaScript']],
    [{ loginUrl: '@js: function login() {}' }, ['JavaScript']],
    [{ jsLib: 'function helper() {}' }, ['JavaScript']],
    [{ ruleSearch: '{"name":"<js>result</js>"}' }, ['JavaScript']],
    [{ exploreUrl: 'Title::/topics,{webView:true}' }, ['WebView']],
    [{ exploreUrl: '[{"title":"@js: title","url":"/topics"}]' }, ['Standard']],
  ])('classifies %j', (fields, labels) => {
    expect(classifyBookSource({ ...base, ...fields } as BookSource)).toEqual(labels)
  })

  it('intersects text aliases, type and group', () => {
    const standard = { ...base, bookSourceGroup: 'One' }
    const dual = { ...base, bookSourceName: 'Dual', bookSourceUrl: 'https://dual.invalid', bookSourceGroup: 'One', searchUrl: '/,{webView:true,js:"result"}' }
    const web = { ...base, bookSourceName: 'Renderer', bookSourceUrl: 'https://web.invalid', bookSourceGroup: 'Two', searchUrl: '/,{webView:true}' }
    const sources = [standard, dual, web]
    expect(filterBookSources(sources, ' JS ', 'One', 'WebView')).toEqual([dual])
    expect(filterBookSources(sources, 'web', '', 'JavaScript')).toEqual([dual])
    expect(filterBookSources(sources, '普通', '', 'Standard')).toEqual([standard])
    expect(filterBookSources(sources, 'DUAL.INVALID', '', 'JavaScript')).toEqual([dual])
    expect(filterBookSources(sources, 'DUAL', 'Two', 'WebView')).toEqual([])
  })
})

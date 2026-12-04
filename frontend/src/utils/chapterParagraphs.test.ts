import { describe, expect, it } from 'vitest'
import { splitIndentedChapterParagraph } from './chapterParagraphs'

describe('splitIndentedChapterParagraph', () => {
  it('restores the boundaries inside a plain paragraph wrapper', () => {
    const chapter = '<p>第一段，夜色如墨。\r\n  第二段说：“往前走！”\r\n\r\n  第三段，A &amp; B。</p>'

    expect(splitIndentedChapterParagraph(chapter)).toBe(
      '<p>第一段，夜色如墨。</p><p>  第二段说：“往前走！”</p><p>  第三段，A &amp; B。</p>',
    )
  })

  it.each([
    '<p>原有的<em>段落</em><br>换行。</p><p>第二段。</p>',
    '<p>普通的 HTML 源码\r\n折行。</p>',
    '<p>包含 <em>行内标签</em> 的内容。\r\n  保留排版。</p>',
    '<p class="note">有自身排版的段落。\r\n  保留排版。</p>',
    '第一段。\r\n  第二段。',
  ])('preserves other chapter markup and text unchanged', (chapter) => {
    expect(splitIndentedChapterParagraph(chapter)).toBe(chapter)
  })
})

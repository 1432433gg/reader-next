import { describe, expect, it } from 'vitest'
import { createHorizontalPosition } from '../src/composables/horizontalPosition'

const pages = (...lengths: number[]) => lengths.map(n => '<p>' + '重'.repeat(n) + '</p>')

describe('horizontal reading position', () => {
  it('tracks a split paragraph inside identical repeated text', () => {
    const position = createHorizontalPosition()
    position.reflow(pages(3, 3, 3, 3))
    position.select(2)
    expect(position.reflow(pages(5, 5, 2))).toBe(1)
    expect(position.reflow(pages(6, 6))).toBe(1)
  })

  it('counts decoded paragraph bodies without the title or markup', () => {
    const position = createHorizontalPosition()
    position.reflow(['<h1>Title</h1><p>&amp;</p><p><mark>字</mark>🙂</p>', '<p>后续</p>'])
    position.select(1)
    expect(position.reflow(['<p>&amp;字🙂后</p>', '<p>续</p>'])).toBe(0)
    expect(position.reflow(['<p>&amp;字🙂</p>', '<p>后续</p>'])).toBe(1)
  })

  it('keeps the original offset even through single-page layouts', () => {
    const position = createHorizontalPosition()
    position.reflow(pages(4, 4, 4))
    position.select(2)
    expect(position.reflow(pages(7, 5))).toBe(1)
    expect(position.reflow(pages(12))).toBe(0)
    expect(position.reflow(pages(4, 4, 4))).toBe(2)
  })

  it('uses a newer forward or backward turn after reflow', () => {
    const position = createHorizontalPosition()
    position.reflow(pages(6, 6))
    position.select(1)
    expect(position.reflow(pages(4, 4, 4))).toBe(1)
    position.select(2)
    expect(position.reflow(pages(7, 5))).toBe(1)
    position.select(0)
    expect(position.reflow(pages(4, 4, 4))).toBe(0)
  })

  it('starts a new chapter at its heading and distinguishes a title-only page', () => {
    const position = createHorizontalPosition()
    const chapter = ['<h1>Title</h1>', ...pages(2, 2)]
    expect(position.reflow(chapter)).toBe(0)
    position.select(1)
    expect(position.reflow(chapter)).toBe(1)
    position.select(2)
    position.reset()
    expect(position.reflow(chapter)).toBe(0)
  })
})

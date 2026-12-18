import { describe, expect, it } from 'vitest'
import { getBrowserCachedChapter, plainFollowId } from './browserCache'

describe('plain chapter upgrade', () => {
  const origin = 'https://fixture.invalid'
  const url = origin + '/one'

  it('matches the default follow identity and binds it to the source and chapter', () => {
    const id = plainFollowId(origin, url)
    expect(id).toBe('29f1fbf4beaaa733bf323cfbc81488cb')
    expect(plainFollowId(origin + '/other', url)).not.toBe(id)
    expect(plainFollowId(origin, url + '/other')).not.toBe(id)
    expect(plainFollowId(origin, url + '%3Fid%3D1')).toBe(plainFollowId(origin, url + '?id=1'))
  })

  it('does not open unscoped browser storage for an unproven legacy session', async () => {
    await expect(getBrowserCachedChapter(origin + '/book', url, 'http')).resolves.toBeNull()
  })
})

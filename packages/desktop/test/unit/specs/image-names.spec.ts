import { describe, expect, it } from 'vitest'
import {
  createImageNameGenerator,
  createUniqueImageName,
  formatImageTimestamp,
  normalizeImageExtension,
  resolveResourceDirectoryName,
  sanitizeNameSegment,
  toPortableRelativeReference
} from 'common/filesystem/imageNames'

describe('unique pasted-image file names', () => {
  it('builds a sortable timestamped name with extension and prefix', () => {
    const name = createUniqueImageName({
      now: () => new Date(2026, 11, 12, 1, 30, 45, 123).getTime(),
      nextSequence: (() => {
        let n = 0
        return () => ++n
      })(),
      random: () => 'a1b2c3d4',
      extension: 'PNG',
      prefix: 'screenshot'
    })
    expect(name).toBe('screenshot-20261212-013045-123-00001-a1b2c3d4.png')
  })

  it('formats timestamps with millisecond precision', () => {
    expect(formatImageTimestamp(new Date(2026, 0, 2, 3, 4, 5, 67).getTime())).toBe(
      '20260102-030405-067'
    )
  })

  it('normalizes extensions from mime-like and file-like input', () => {
    expect(normalizeImageExtension('png')).toBe('.png')
    expect(normalizeImageExtension('.JPG')).toBe('.jpg')
    expect(normalizeImageExtension('image/jpeg')).toBe('.jpg')
    expect(normalizeImageExtension('image/svg+xml')).toBe('.svg')
    expect(normalizeImageExtension('')).toBe('.png')
    expect(normalizeImageExtension(null)).toBe('.png')
    expect(normalizeImageExtension('svg?x=1')).toBe('.svg')
  })

  it('sanitizes characters that are illegal in file names', () => {
    expect(sanitizeNameSegment('a/b\\c:d*e?f"g<h>i|j')).toBe('a-b-c-d-e-f-g-h-i-j')
    expect(sanitizeNameSegment('   ', 'fallback')).toBe('fallback')
    expect(sanitizeNameSegment('..hidden..')).toBe('hidden')
  })

  it('keeps 50 rapid calls unique even with a fixed clock and entropy', () => {
    const names = new Set<string>()
    const generator = createImageNameGenerator({
      now: () => 1_700_000_000_000,
      random: () => 'fixedentropy'
    })
    for (let i = 0; i < 50; i++) names.add(generator())
    expect(names.size).toBe(50)
    for (const name of names) {
      expect(name).toMatch(/^screenshot-\d{8}-\d{6}-\d{3}-\d{5}-fixedentropy\.png$/)
    }
  })

  it('uses the process-wide counter so direct calls stay unique in the same millisecond', () => {
    const first = createUniqueImageName({ now: () => 123 })
    const second = createUniqueImageName({ now: () => 123 })
    expect(first).not.toBe(second)
  })

  it('resolves the resource directory name with the filename placeholder', () => {
    expect(resolveResourceDirectoryName('${filename}.assets', '/docs/price$$list.md')).toBe(
      'price$$list.assets'
    )
    expect(resolveResourceDirectoryName(undefined, '/docs/note.md')).toBe('assets')
    expect(resolveResourceDirectoryName('', '/docs/note.md')).toBe('assets')
    expect(resolveResourceDirectoryName('img/sub dir', '/docs/note.md')).toBe('img/sub-dir')
    // Illegal segments are sanitized rather than producing an unwritable path.
    expect(resolveResourceDirectoryName('a/b: c', '/docs/note.md')).toBe('a/b-c')
  })

  it('converts platform relative paths to portable Markdown references', () => {
    expect(toPortableRelativeReference('assets\\screenshot-1.png')).toBe('assets/screenshot-1.png')
    expect(toPortableRelativeReference('assets/x.png')).toBe('assets/x.png')
  })
})

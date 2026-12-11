import { afterEach, describe, expect, it, vi } from 'vitest'
import path from 'pathe'

vi.mock('@/util/index', () => ({ isLinux: false }))

import { resolveClipboardPasteImagePath } from '@/util/clipboard'

const stubWindow = (clipboard: Record<string, unknown>) => {
  vi.stubGlobal('window', { path, electron: { clipboard } })
}

afterEach(() => vi.unstubAllGlobals())

describe('resolveClipboardPasteImagePath', () => {
  it('writes a bitmap screenshot into the document assets dir with a unique name', async() => {
    const saveBitmapFile = vi.fn(async(targetPath: string) => ({
      ok: true as const,
      path: targetPath,
      bytes: 12
    }))
    const guessFilePath = vi.fn(async() => '')
    stubWindow({ guessFilePath, saveBitmapFile })

    const result = await resolveClipboardPasteImagePath({
      documentPath: '/docs/note.md',
      saveBitmap: true
    })

    expect(guessFilePath).toHaveBeenCalledOnce()
    expect(saveBitmapFile).toHaveBeenCalledOnce()
    const target = saveBitmapFile.mock.calls[0][0] as string
    expect(target).toMatch(/^\/docs\/assets\/screenshot-\d{8}-\d{6}-\d{3}-\d{5}-[0-9a-f]{8}\.png$/)
    expect(result).toBe(target)
  })

  it('uses the editor-resolved resource directory (including ${filename} and project base)', async() => {
    const saveBitmapFile = vi.fn(async(targetPath: string) => ({
      ok: true as const,
      path: targetPath,
      bytes: 1
    }))
    stubWindow({ guessFilePath: vi.fn(async() => ''), saveBitmapFile })

    await resolveClipboardPasteImagePath({
      documentPath: '/project/docs/note.md',
      resourceDir: '/project/note.assets',
      saveBitmap: true
    })

    const target = saveBitmapFile.mock.calls[0][0] as string
    expect(target.startsWith('/project/note.assets/screenshot-')).toBe(true)
  })

  it('passes through a copied image file reference without writing a bitmap', async() => {
    const saveBitmapFile = vi.fn()
    stubWindow({
      guessFilePath: vi.fn(async() => '/Users/me/Pictures/shot.png'),
      saveBitmapFile
    })

    const result = await resolveClipboardPasteImagePath({
      documentPath: '/docs/note.md',
      saveBitmap: true
    })

    expect(result).toBe('/Users/me/Pictures/shot.png')
    expect(saveBitmapFile).not.toHaveBeenCalled()
  })

  it('returns an empty path when bitmap persistence is disabled (upload/path actions)', async() => {
    const saveBitmapFile = vi.fn()
    stubWindow({ guessFilePath: vi.fn(async() => ''), saveBitmapFile })

    const result = await resolveClipboardPasteImagePath({
      documentPath: '/docs/note.md',
      saveBitmap: false
    })

    expect(result).toBe('')
    expect(saveBitmapFile).not.toHaveBeenCalled()
  })

  it('falls back to the data-URL paste path when the clipboard has no bitmap', async() => {
    const saveBitmapFile = vi.fn(async() => null)
    stubWindow({ guessFilePath: vi.fn(async() => ''), saveBitmapFile })

    const result = await resolveClipboardPasteImagePath({
      documentPath: '/docs/note.md',
      saveBitmap: true
    })

    expect(result).toBe('')
  })

  it('does not persist bitmaps for a never-saved document', async() => {
    const saveBitmapFile = vi.fn()
    stubWindow({ guessFilePath: vi.fn(async() => ''), saveBitmapFile })

    const result = await resolveClipboardPasteImagePath({
      documentPath: null,
      saveBitmap: true
    })

    expect(result).toBe('')
    expect(saveBitmapFile).not.toHaveBeenCalled()
  })
})

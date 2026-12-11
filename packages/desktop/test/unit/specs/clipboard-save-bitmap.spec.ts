// @vitest-environment node

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

const { handlers, clipboard } = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => Promise<unknown>>(),
  clipboard: {
    read: vi.fn(),
    writeText: vi.fn()
  }
}))

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, handler: (...args: unknown[]) => Promise<unknown>) =>
      handlers.set(channel, handler),
    on: vi.fn()
  },
  clipboard,
  shell: {}
}))
vi.mock('main_renderer/ipc/clipboardImage', () => ({ writeClipboardImage: vi.fn() }))
vi.mock('electron-log', () => ({ default: { error: vi.fn() } }))

import { registerShellHandlers } from 'main_renderer/ipc/shell'

const invokeSave = (targetPath: string) => {
  const handler = handlers.get('mt::clipboard::save-bitmap-file')
  if (!handler) throw new Error('Missing save-bitmap-file handler')
  return handler(undefined, { targetPath }) as Promise<
    { ok: true; path: string; bytes: number } | { ok: false; error: string } | null
  >
}

beforeEach(() => {
  vi.resetAllMocks()
  handlers.clear()
  registerShellHandlers()
})

describe('mt::clipboard::save-bitmap-file', () => {
  it('writes the clipboard PNG bytes to the requested unique path', async() => {
    const dir = await mkdtemp(path.join(tmpdir(), 'mt-clipboard-bitmap-'))
    const target = path.join(dir, 'assets', 'screenshot-1.png')
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4])
    clipboard.read.mockResolvedValue([
      { types: ['text/plain', 'image/png'], getType: async() => new Blob([png]) }
    ])

    const result = await invokeSave(target)

    expect(result).toEqual({ ok: true, path: target, bytes: png.length })
    const { readFile } = await import('node:fs/promises')
    expect(await readFile(target)).toEqual(png)
    await rm(dir, { recursive: true, force: true })
  })

  it('returns null when the clipboard has no bitmap', async() => {
    clipboard.read.mockResolvedValue([
      { types: ['text/plain'], getType: async() => new Blob(['text']) }
    ])

    const result = await invokeSave(path.join(tmpdir(), 'never-written.png'))
    expect(result).toBeNull()
  })

  it('reports a collision instead of overwriting an existing file', async() => {
    const dir = await mkdtemp(path.join(tmpdir(), 'mt-clipboard-collision-'))
    const target = path.join(dir, 'exists.png')
    await writeFile(target, 'already there')
    clipboard.read.mockResolvedValue([
      { types: ['image/png'], getType: async() => new Blob([Buffer.from('new')]) }
    ])

    const result = await invokeSave(target)

    expect(result?.ok).toBe(false)
    const { readFile } = await import('node:fs/promises')
    expect(await readFile(target, 'utf8')).toBe('already there')
    await rm(dir, { recursive: true, force: true })
  })

  it('rejects an empty target path', async() => {
    const result = await invokeSave('')
    expect(result).toEqual({ ok: false, error: 'Missing target path' })
  })
})

import { ipcMain, shell, clipboard } from 'electron'
import log from 'electron-log'
import path from 'path'
import { ensureDir, writeFile } from 'fs-extra'
import { fileURLToPath } from 'url'
import type { ClipboardImageWriteOptions, ClipboardSaveBitmapRequest } from '@shared/types/ipc'
import { writeClipboardImage } from './clipboardImage'

export const registerShellHandlers = (): void => {
  ipcMain.handle('mt::shell::open-external', async(_e, url: string) => {
    try {
      await shell.openExternal(url)
      return true
    } catch (err) {
      log.error('shell.openExternal failed:', err)
      return false
    }
  })
  ipcMain.on('mt::shell::open-external', (_e, url: string) => {
    shell.openExternal(url).catch((err) => log.error('shell.openExternal failed:', err))
  })
  ipcMain.on('mt::shell::show-item', (_e, fullPath: string) => {
    try {
      shell.showItemInFolder(fullPath)
    } catch (err) {
      log.error('shell.showItemInFolder failed:', err)
    }
  })
  ipcMain.handle('mt::shell::open-path', async(_e, fullPath: string) => {
    try {
      return await shell.openPath(fullPath)
    } catch (err) {
      log.error('shell.openPath failed:', err)
      return String(err instanceof Error ? err.message : err)
    }
  })

  ipcMain.handle('mt::clipboard::write-text', async(_e, text: string) => {
    try {
      await clipboard.writeText(text)
      return true
    } catch {
      return false
    }
  })
  ipcMain.handle(
    'mt::clipboard::write-image',
    async(event, png: Uint8Array, options?: ClipboardImageWriteOptions) => {
      try {
        return await writeClipboardImage(event.sender.id, png, options)
      } catch (err) {
        log.error('clipboard.write failed:', err)
        return false
      }
    }
  )

  ipcMain.handle('mt::clipboard::read-text', async() => {
    try {
      return await clipboard.readText()
    } catch {
      return ''
    }
  })

  ipcMain.handle('mt::clipboard::guess-file-path', async() => {
    try {
      // Electron maps native file references to this MIME type on all platforms.
      const items = await clipboard.read()
      for (const item of items) {
        if (!item.types.includes('text/uri-list')) continue
        const blob = await item.getType('text/uri-list')
        const uri = (await blob.text()).split(/\r?\n/).find((line) => /^file:\/\//i.test(line))
        if (uri) {
          return fileURLToPath(uri)
        }
      }
      return ''
    } catch (err) {
      log.error('clipboard.guess-file-path failed:', err)
      return ''
    }
  })

  // Persist the OS clipboard bitmap directly to a renderer-chosen unique path.
  // Going through the main process avoids a base64 data-URL round trip through
  // the sandboxed renderer for every screenshot paste.
  ipcMain.handle(
    'mt::clipboard::save-bitmap-file',
    async(_e, request: ClipboardSaveBitmapRequest) => {
      try {
        const targetPath = request?.targetPath
        if (!targetPath || typeof targetPath !== 'string')
          return { ok: false as const, error: 'Missing target path' }

        let buffer: Buffer | null = null
        const items = await clipboard.read()
        const item = items.find((entry) => entry.types.includes('image/png'))
        if (item) {
          const blob = await item.getType('image/png')
          buffer = Buffer.from(await blob.arrayBuffer())
        }
        if (!buffer || buffer.length === 0) return null

        await ensureDir(path.dirname(targetPath))
        // The renderer generates a unique name per paste; `wx` turns any
        // unexpected collision into an error instead of overwriting a file.
        await writeFile(targetPath, buffer, { flag: 'wx' })
        return { ok: true as const, path: targetPath, bytes: buffer.length }
      } catch (err) {
        log.error('clipboard.save-bitmap-file failed:', err)
        return {
          ok: false as const,
          error: err instanceof Error ? err.message : String(err)
        }
      }
    }
  )
}

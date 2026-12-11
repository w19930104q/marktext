import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { access, mkdtemp, readFile, readdir, rename, rm, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'pathe'
import {
  createAsyncQueue,
  isPathWithinDirectory,
  saveImageToDocumentResources
} from '@/util/pastedImageStore'

interface FakeWindow {
  path: typeof path
  fileUtils: {
    ensureDir: (p: string) => Promise<void>
    writeFile: (p: string, data: Uint8Array) => Promise<void>
  }
}

const tempDirs: string[] = []

const makeHarness = async(): Promise<{ root: string; docPath: string; win: FakeWindow }> => {
  const root = await mkdtemp(path.join(tmpdir(), 'mt-paste-images-'))
  tempDirs.push(root)
  const docPath = path.join(root, 'notes', 'demo.md')
  await mkdir(path.dirname(docPath), { recursive: true })
  const win: FakeWindow = {
    path,
    fileUtils: {
      ensureDir: async(p) => {
        await mkdir(p, { recursive: true })
      },
      writeFile: async(p, data) => {
        // pathe gives POSIX paths; node fs on Linux accepts them directly.
        const { writeFile } = await import('node:fs/promises')
        await writeFile(p, Buffer.from(data))
      }
    }
  }
  ;(window as unknown as { path: typeof path }).path = path
  ;(window as unknown as { fileUtils: FakeWindow['fileUtils'] }).fileUtils = win.fileUtils
  return { root, docPath, win }
}

afterEach(async() => {
  for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true })
})

describe('saveImageToDocumentResources', () => {
  it('saves one bitmap with a unique name under <docDir>/assets and returns a relative ref', async() => {
    const { docPath } = await makeHarness()
    const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3])
    const saved = await saveImageToDocumentResources({ documentPath: docPath, image: bytes })

    expect(saved.relativeSrc).toMatch(
      /^assets\/screenshot-\d{8}-\d{6}-\d{3}-\d{5}-[0-9a-f]{8}\.png$/
    )
    expect(path.isAbsolute(saved.absolutePath)).toBe(true)
    expect(saved.absolutePath.startsWith(path.join(path.dirname(docPath), 'assets'))).toBe(true)
    expect(saved.byteLength).toBe(bytes.length)

    const onDisk = await readFile(saved.absolutePath)
    expect([...onDisk]).toEqual([...bytes])
  })

  it('decodes a data URL to the same bytes and keeps the image extension', async() => {
    const { docPath } = await makeHarness()
    const original = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
      'base64'
    )
    const dataUrl = `data:image/png;base64,${original.toString('base64')}`
    const saved = await saveImageToDocumentResources({ documentPath: docPath, image: dataUrl })
    expect(saved.fileName.endsWith('.png')).toBe(true)
    expect([...(await readFile(saved.absolutePath))]).toEqual([...original])
  })

  it('persists 50 concurrent pastes as 50 distinct files with matching bytes and relative refs', async() => {
    const { docPath } = await makeHarness()
    const inputs = Array.from({ length: 50 }, (_, i) => {
      const bytes = new Uint8Array(256)
      for (let j = 0; j < bytes.length; j++) bytes[j] = (i * 7 + j * 3) % 256
      return bytes
    })

    const results = await Promise.all(
      inputs.map((image) => saveImageToDocumentResources({ documentPath: docPath, image }))
    )

    const absolutePaths = new Set(results.map((r) => r.absolutePath))
    const relativeRefs = new Set(results.map((r) => r.relativeSrc))
    expect(absolutePaths.size).toBe(50)
    expect(relativeRefs.size).toBe(50)

    const assetsDir = path.join(path.dirname(docPath), 'assets')
    const onDisk = (await readdir(assetsDir)).sort()
    expect(onDisk.length).toBe(50)
    expect(new Set(onDisk).size).toBe(50)

    for (let i = 0; i < results.length; i++) {
      const ref = results[i].relativeSrc
      // The relative reference resolves against the document directory, the
      // same anchor the editor engine uses (window.DIRNAME).
      const resolved = path.resolve(path.dirname(docPath), ref)
      const contents = await readFile(resolved)
      expect([...contents]).toEqual([...inputs[i]])
      expect(contents.length).toBe(inputs[i].length)
    }
  })

  it('honors a custom resource directory including the ${filename} placeholder', async() => {
    const { docPath } = await makeHarness()
    const saved = await saveImageToDocumentResources({
      documentPath: docPath,
      image: new Uint8Array([1]),
      resourceDirName: '${filename}.assets'
    })
    expect(saved.relativeSrc).toMatch(/^demo\.assets\/screenshot-.*\.png$/)
    expect(saved.absolutePath).toContain(`${path.sep}demo.assets${path.sep}`)
  })

  it('accepts an explicit resolved resource directory (project-root base)', async() => {
    const root = await mkdtemp(path.join(tmpdir(), 'mt-paste-project-'))
    tempDirs.push(root)
    const docPath = path.join(root, 'docs', 'note.md')
    await mkdir(path.dirname(docPath), { recursive: true })
    const resourceDir = path.join(root, 'shared-assets')
    ;(window as unknown as { path: typeof path }).path = path
    ;(window as unknown as { fileUtils: FakeWindow['fileUtils'] }).fileUtils = {
      ensureDir: async(p) => {
        await mkdir(p, { recursive: true })
      },
      writeFile: async(p, data) => {
        const fsp = await import('node:fs/promises')
        await fsp.writeFile(p, Buffer.from(data))
      }
    }
    const saved = await saveImageToDocumentResources({
      documentPath: docPath,
      image: new Uint8Array([9]),
      resourceDir
    })
    expect(saved.absolutePath.startsWith(resourceDir)).toBe(true)
    expect(saved.relativeSrc).toMatch(/^\.\.\/shared-assets\/screenshot-.*\.png$/)
  })

  it('rejects a missing document path', async() => {
    await expect(
      saveImageToDocumentResources({ documentPath: '', image: new Uint8Array([1]) })
    ).rejects.toThrow(/saved document path/)
  })

  it('keeps the relative reference valid after the document folder is moved', async() => {
    const { docPath } = await makeHarness()
    const bytes = new Uint8Array([10, 20, 30, 40])
    const saved = await saveImageToDocumentResources({ documentPath: docPath, image: bytes })

    const docDir = path.dirname(docPath)
    const movedDir = path.join(path.dirname(docDir), 'relocated-notes')
    await rename(docDir, movedDir)

    const movedDocPath = path.join(movedDir, 'demo.md')
    const resolvedAfterMove = path.resolve(path.dirname(movedDocPath), saved.relativeSrc)
    expect([...(await readFile(resolvedAfterMove))]).toEqual([...bytes])

    // The reference is relative, so nothing in the Markdown depends on the
    // original directory; the old absolute location is gone after the move.
    await expect(access(path.resolve(docDir, saved.relativeSrc))).rejects.toThrow()
    expect(saved.relativeSrc.startsWith('assets/')).toBe(true)
  })
})

describe('isPathWithinDirectory', () => {
  beforeEach(() => {
    ;(window as unknown as { path: typeof path }).path = path
  })

  it('accepts the directory itself and descendants', () => {
    expect(isPathWithinDirectory('/docs/assets/x.png', '/docs/assets')).toBe(true)
    expect(isPathWithinDirectory('/docs/assets/sub/x.png', '/docs/assets')).toBe(true)
    expect(isPathWithinDirectory('/docs/assets', '/docs/assets')).toBe(true)
  })

  it('rejects siblings and parent traversal', () => {
    expect(isPathWithinDirectory('/docs/other/x.png', '/docs/assets')).toBe(false)
    expect(isPathWithinDirectory('/docs/assets2/x.png', '/docs/assets')).toBe(false)
    expect(isPathWithinDirectory('/docs/../etc/x.png', '/docs/assets')).toBe(false)
  })
})

describe('createAsyncQueue', () => {
  it('limits concurrent tasks and runs all tasks', async() => {
    const queue = createAsyncQueue(2)
    let active = 0
    let maxActive = 0
    const tasks = Array.from({ length: 20 }, (_, i) =>
      queue(async() => {
        active += 1
        maxActive = Math.max(maxActive, active)
        await new Promise((resolve) => setTimeout(resolve, 5))
        active -= 1
        return i
      })
    )
    const results = await Promise.all(tasks)
    expect(results).toEqual(Array.from({ length: 20 }, (_, i) => i))
    expect(maxActive).toBe(2)
  })

  it('releases a slot when a task rejects', async() => {
    const queue = createAsyncQueue(1)
    await expect(queue(async() => Promise.reject(new Error('boom')))).rejects.toThrow('boom')
    expect(await queue(async() => 'after')).toBe('after')
  })
})

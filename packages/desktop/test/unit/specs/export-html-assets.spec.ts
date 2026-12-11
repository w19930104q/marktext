// @vitest-environment node

import { afterEach, describe, expect, it } from 'vitest'
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  bundleHtmlImages,
  fileUrlToFileSystemPath,
  findLocalImageRefs,
  resolveImageRefPath,
  rewriteHtmlImageRefs
} from 'main_renderer/utils/exportHtmlAssets'

const dirs: string[] = []
const makeDir = async(prefix: string): Promise<string> => {
  const dir = await mkdtemp(path.join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

afterEach(async() => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true })
})

describe('export HTML image reference resolution', () => {
  it('maps file URLs to filesystem paths on Linux, Windows and UNC', () => {
    expect(fileUrlToFileSystemPath('file:///tmp/docs/assets/a.png')).toBe('/tmp/docs/assets/a.png')
    expect(fileUrlToFileSystemPath('file:///C:/Users/Alice/My%20Pics/a.png')).toBe(
      'C:\\Users\\Alice\\My Pics\\a.png'
    )
    expect(fileUrlToFileSystemPath('file://host/share/a.png')).toBe('//host/share/a.png')
    expect(fileUrlToFileSystemPath('https://example.com/a.png')).toBeNull()
    expect(fileUrlToFileSystemPath('not a url')).toBeNull()
  })

  it('resolves relative references against the source document directory', () => {
    expect(resolveImageRefPath('assets/a.png', '/docs')).toBe(path.resolve('/docs/assets/a.png'))
    expect(resolveImageRefPath('assets/a.png?v=2', '/docs')).toBe(
      path.resolve('/docs/assets/a.png')
    )
    expect(resolveImageRefPath('https://example.com/a.png', '/docs')).toBeNull()
    expect(resolveImageRefPath('data:image/png;base64,AAAA', '/docs')).toBeNull()
    expect(resolveImageRefPath('/api/image?id=1', '/docs')).toBe('/api/image?id=1'.split('?')[0])
  })

  it('collects image refs from img tags, SVG images and CSS url()', () => {
    const html = `
      <img src="assets/a.png" alt="a">
      <img src='file:///tmp/b.jpg'>
      <svg><image href="assets/c.svg" xlink:href="assets/c.svg"></image></svg>
      <style>.x { background: url("assets/bg.png"); }</style>
      <img src="https://remote/x.png">
      <img src="data:image/png;base64,AAAA">
    `
    const refs = findLocalImageRefs(html)
    expect(refs).toContain('assets/a.png')
    expect(refs).toContain('file:///tmp/b.jpg')
    expect(refs).toContain('assets/c.svg')
    expect(refs).toContain('assets/bg.png')
    expect(refs).toContain('https://remote/x.png')
    expect(refs).toContain('data:image/png;base64,AAAA')
  })

  it('rewrites only mapped references and keeps quote style', () => {
    const html = `<img src="old.png"><img src="keep.png"><div style="background:url('old.png')"></div>`
    const rewritten = rewriteHtmlImageRefs(html, new Map([['old.png', 'assets/new.png']]))
    expect(rewritten).toContain('<img src="assets/new.png">')
    expect(rewritten).toContain('<div style="background:url(\'assets/new.png\')"></div>')
    expect(rewritten).toContain('<img src="keep.png">')
  })
})

describe('bundleHtmlImages export integration', () => {
  it('copies local images next to the exported HTML and rewrites absolute file:// refs to relative', async() => {
    const root = await makeDir('mt-export-html-')
    const sourceDir = path.join(root, 'doc')
    const sourceAssets = path.join(sourceDir, 'assets')
    await mkdir(sourceAssets, { recursive: true })
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4])
    const jpgBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 9, 8, 7])
    await writeFile(path.join(sourceAssets, 'a.png'), pngBytes)
    await writeFile(path.join(sourceAssets, 'b.jpg'), jpgBytes)

    const exportDir = path.join(root, 'export')
    await mkdir(exportDir, { recursive: true })
    const htmlFilePath = path.join(exportDir, 'report.html')
    const html = [
      '<article class="markdown-body">',
      `<p><img src="file://${sourceAssets.replace(/\\/g, '/')}/a.png" alt="a"></p>`,
      '<p><img src="assets/b.jpg"></p>',
      '<p><img src="https://example.com/remote.png"></p>',
      '<p><img src="data:image/png;base64,iVBORw0KGgo="></p>',
      '<style>body{background:url(file://' + sourceAssets.replace(/\\/g, '/') + '/a.png)}</style>',
      '</article>'
    ].join('\n')

    const result = await bundleHtmlImages({ html, htmlFilePath, sourceDir })

    expect(result.copiedCount).toBe(2)
    expect(result.unresolvedRefs).toEqual([])
    // Both the <img> and the CSS url() pointing at a.png collapse to one asset mapping.
    const assetRefs = result.assets.map((asset) => asset.relativeRef)
    expect(assetRefs.filter((ref) => ref.endsWith('.png'))).toHaveLength(1)
    expect(assetRefs.some((ref) => ref.endsWith('.jpg'))).toBe(true)

    const files = await readdir(path.join(exportDir, 'assets'))
    expect(files.length).toBe(2)

    // The rewritten HTML is portable: every local src is a relative assets/ path.
    expect(result.html).not.toContain('file://')
    expect(result.html).toContain('src="assets/')
    expect(result.html).toContain('https://example.com/remote.png')
    expect(result.html).toContain('data:image/png;base64,iVBORw0KGgo=')
    expect(result.html).toMatch(/url\(assets\/[0-9a-f]+\.png\)/)

    // The copied bytes match the sources.
    const pngDest = result.assets.find((asset) => asset.sourcePath.endsWith('a.png'))
    const jpgDest = result.assets.find((asset) => asset.sourcePath.endsWith('b.jpg'))
    if (!pngDest || !jpgDest) throw new Error('Expected both bundled assets')
    expect(await readFile(pngDest.destinationPath)).toEqual(pngBytes)
    expect(await readFile(jpgDest.destinationPath)).toEqual(jpgBytes)

    // Every rewritten reference resolves to a file inside the export product.
    for (const asset of result.assets) {
      const resolved = path.resolve(exportDir, asset.relativeRef)
      expect((await readFile(resolved)).length).toBeGreaterThan(0)
    }
  })

  it('reuses images already inside the export assets directory when exporting next to the document', async() => {
    const root = await makeDir('mt-export-inplace-')
    const sourceAssets = path.join(root, 'assets')
    await mkdir(sourceAssets, { recursive: true })
    await writeFile(path.join(sourceAssets, 'screenshot-1.png'), Buffer.from('shot'))
    const htmlFilePath = path.join(root, 'note.html')
    const html = `<img src="file://${sourceAssets.replace(/\\/g, '/')}/screenshot-1.png">`

    const result = await bundleHtmlImages({ html, htmlFilePath, sourceDir: root })

    expect(result.copiedCount).toBe(0)
    expect(result.reusedCount).toBe(1)
    expect(result.assets[0].destinationPath).toBe(path.join(sourceAssets, 'screenshot-1.png'))
    expect(result.html).toBe('<img src="assets/screenshot-1.png">')
  })

  it('keeps unresolved local references and reports them', async() => {
    const root = await makeDir('mt-export-missing-')
    const htmlFilePath = path.join(root, 'out.html')
    const missing = path.join(root, 'gone.png')
    const html = `<img src="file://${missing.replace(/\\/g, '/')}"><img src="assets/also-missing.png">`

    const result = await bundleHtmlImages({ html, htmlFilePath, sourceDir: root })

    expect(result.unresolvedRefs).toHaveLength(2)
    expect(result.html).toContain(`file://${missing.replace(/\\/g, '/')}`)
    expect(result.html).toContain('assets/also-missing.png')
  })

  it('uses a custom companion directory name', async() => {
    const root = await makeDir('mt-export-custom-')
    const source = path.join(root, 'a.png')
    await writeFile(source, Buffer.from('abc'))
    const htmlFilePath = path.join(root, 'report.html')
    const html = `<img src="file://${source.replace(/\\/g, '/')}">`

    const result = await bundleHtmlImages({
      html,
      htmlFilePath,
      assetsDirName: 'report_assets'
    })
    expect(result.assets[0].relativeRef.startsWith('report_assets/')).toBe(true)
    expect(await readdir(path.join(root, 'report_assets'))).toHaveLength(1)
    expect(result.html).toContain('src="report_assets/')
  })

  it('bundles 50 distinct pasted screenshots without name collisions', async() => {
    const root = await makeDir('mt-export-fifty-')
    const sourceDir = path.join(root, 'doc')
    const sourceAssets = path.join(sourceDir, 'assets')
    await mkdir(sourceAssets, { recursive: true })
    const refs: string[] = []
    for (let i = 0; i < 50; i++) {
      const name = `screenshot-${String(i).padStart(3, '0')}.png`
      const bytes = Buffer.alloc(64, i % 256)
      await writeFile(path.join(sourceAssets, name), bytes)
      refs.push(`file://${path.join(sourceAssets, name).replace(/\\/g, '/')}`)
    }
    const exportDir = path.join(root, 'site')
    await mkdir(exportDir, { recursive: true })
    const htmlFilePath = path.join(exportDir, 'page.html')
    const html = `<article>${refs.map((ref) => `<img src="${ref}">`).join('\n')}</article>`

    const result = await bundleHtmlImages({ html, htmlFilePath, sourceDir })

    expect(result.copiedCount).toBe(50)
    const exportedFiles = await readdir(path.join(exportDir, 'assets'))
    expect(exportedFiles.length).toBe(50)
    const rewrittenSrcs = [...result.html.matchAll(/<img src="(assets\/[^"]+)"/g)].map((m) => m[1])
    expect(rewrittenSrcs).toHaveLength(50)
    expect(new Set(rewrittenSrcs).size).toBe(50)
    for (const ref of rewrittenSrcs) {
      await readFile(path.resolve(exportDir, ref))
    }
  })
})

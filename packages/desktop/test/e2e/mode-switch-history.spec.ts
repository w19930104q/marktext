import { expect, test, type Page } from '@playwright/test'
import {
  launchWithMarkdown,
  waitForMenuReady,
  placeCaretInEditor,
  enterSourceMode,
  exitSourceMode,
  sendIpcToRenderer
} from './helpers'

interface PiniaEditorStore {
  currentFile?: { markdown?: string }
}

interface VueAppRoot extends HTMLElement {
  __vue_app__?: {
    config: {
      globalProperties: {
        $pinia?: { _s: Map<string, PiniaEditorStore> }
      }
    }
  }
}

const editorMarkdown = (page: Page): Promise<string> =>
  page.evaluate(() => {
    const root = document.querySelector('#app') as VueAppRoot | null
    return (
      root?.__vue_app__?.config.globalProperties.$pinia?._s.get('editor')?.currentFile?.markdown ??
      ''
    )
  })

const undo = (app: Parameters<typeof sendIpcToRenderer>[0]): Promise<void> =>
  sendIpcToRenderer(app, 'mt::editor-edit-action', 'undo')
const redo = (app: Parameters<typeof sendIpcToRenderer>[0]): Promise<void> =>
  sendIpcToRenderer(app, 'mt::editor-edit-action', 'redo')

test('20 unchanged mode switches preserve WY undo/redo history and caret paragraph', async() => {
  test.setTimeout(180000)
  const { app, page } = await launchWithMarkdown('BASE LINE\n\nTARGET PARAGRAPH\n')
  await waitForMenuReady(app)

  await placeCaretInEditor(page)
  await page.keyboard.type(' ALPHA')
  await page.waitForTimeout(1200)
  await placeCaretInEditor(page)
  await page.keyboard.type(' BETA')
  await page.waitForTimeout(1200)
  await placeCaretInEditor(page)
  await page.keyboard.type(' GAMMA')
  await page.waitForTimeout(1200)

  await expect.poll(() => editorMarkdown(page), { timeout: 5000 }).toContain('ALPHA BETA GAMMA')

  for (let i = 0; i < 20; i++) {
    await enterSourceMode(page, app)
    const sourceCursor = await page.evaluate(() => {
      const cm = (
        document.querySelector('.source-code .CodeMirror') as Element & {
          CodeMirror?: { getCursor(): { line: number; ch: number } }
        }
      ).CodeMirror
      return cm?.getCursor() ?? null
    })
    expect(sourceCursor).not.toBeNull()
    await exitSourceMode(page, app)
  }

  await expect.poll(() => editorMarkdown(page), { timeout: 5000 }).toContain('ALPHA BETA GAMMA')

  await undo(app)
  await expect.poll(() => editorMarkdown(page), { timeout: 5000 }).not.toContain('GAMMA')
  await undo(app)
  await expect.poll(() => editorMarkdown(page), { timeout: 5000 }).not.toContain('BETA')
  await undo(app)
  await expect.poll(() => editorMarkdown(page), { timeout: 5000 }).not.toContain('ALPHA')
  await expect.poll(() => editorMarkdown(page), { timeout: 5000 }).toContain('BASE LINE')

  await redo(app)
  await expect.poll(() => editorMarkdown(page), { timeout: 5000 }).toContain('ALPHA')
  await redo(app)
  await expect.poll(() => editorMarkdown(page), { timeout: 5000 }).toContain('BETA')
  await redo(app)
  await expect.poll(() => editorMarkdown(page), { timeout: 5000 }).toContain('GAMMA')

  await enterSourceMode(page, app)
  await page.evaluate(() => {
    const cm = (
      document.querySelector('.source-code .CodeMirror') as Element & {
        CodeMirror?: { setCursor(p: { line: number; ch: number }): void; focus(): void }
      }
    ).CodeMirror
    if (!cm) throw new Error('CodeMirror instance was not mounted')
    cm.setCursor({ line: 2, ch: 7 })
    cm.focus()
  })
  await page.waitForTimeout(200)
  await exitSourceMode(page, app)
  await page.waitForTimeout(300)
  const selectionText = await page.evaluate(() => {
    const selection = window.getSelection()
    if (!selection || selection.rangeCount === 0) return ''
    let node: Node | null = selection.getRangeAt(0).startContainer
    while (node && node !== document.body) {
      if (node instanceof HTMLElement && node.matches('p, h1, h2, h3, li'))
        return node.textContent || ''
      node = node.parentNode
    }
    return ''
  })
  expect(selectionText).toContain('TARGET PARAGRAPH')
  await app.close()
})

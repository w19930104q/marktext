import { isLinux } from './index'
import {
  createUniqueImageName,
  resolveResourceDirectoryName,
  DEFAULT_IMAGE_RESOURCE_DIR
} from 'common/filesystem/imageNames'

interface ImageClipboardFallback {
  text: string
  html: string
  marker: string
}

const MAX_PIXELS = 40_000_000

export const readImagePng = async(src: string): Promise<Uint8Array> => {
  const result = await window.electron.clipboard.readImageSource(src)
  if (!result.ok) throw new Error(result.error)
  const bytes = new Uint8Array(result.data)
  let binary = ''
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000))
  }
  const image = new Image()
  await new Promise<void>((resolve, reject) => {
    const timer = window.setTimeout(() => reject(new Error('Image decoding timed out')), 15_000)
    image.onload = () => {
      window.clearTimeout(timer)
      resolve()
    }
    image.onerror = () => {
      window.clearTimeout(timer)
      reject(new Error('Image could not be decoded'))
    }
    image.src = `data:${result.mime};base64,${btoa(binary)}`
  })
  const { naturalWidth: width, naturalHeight: height } = image
  if (!width || !height || width * height > MAX_PIXELS)
    throw new Error('Image dimensions are too large')
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  try {
    const context = canvas.getContext('2d')
    if (!context) throw new Error('Image could not be copied')
    context.drawImage(image, 0, 0)
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'))
    if (!blob) throw new Error('Image could not be copied')
    return new Uint8Array(await blob.arrayBuffer())
  } finally {
    canvas.width = canvas.height = 0
  }
}

export const copyImageToClipboard = async(
  load: () => Promise<Uint8Array>,
  data?: ImageClipboardFallback,
  isCurrent: () => boolean = () => true
): Promise<boolean> => {
  const clipboard = window.electron.clipboard
  const ticket = await clipboard.beginImageCopy(data?.marker)
  if (ticket === null) return false
  try {
    const png = await load()
    if (!isCurrent()) return false
    return await clipboard.writeImage(png, { ticket, text: data?.text, html: data?.html })
  } finally {
    await clipboard.cancelImageCopy(ticket)
  }
}

/**
 * Cross-document imageAction expects an absolute filesystem path for local images.
 * Decode file URL escapes and omit query/hash suffixes used by the editor's cache;
 * non-file URLs pass through unchanged.
 */
export const clipboardImagePath = (src: string): string => {
  const url = new URL(src)
  if (url.protocol !== 'file:') return src
  let pathname = decodeURIComponent(url.pathname)
  if (url.hostname) pathname = `//${url.hostname}${pathname}`
  // File URLs prefix Windows drive letters with '/', which filesystem paths omit.
  if (window.electron.process.platform === 'win32' && /^\/[a-z]:/i.test(pathname))
    pathname = pathname.slice(1)
  return pathname
}

export const guessClipboardFilePath = async(): Promise<string> => {
  if (isLinux) return ''
  try {
    const result = await window.electron.clipboard.guessFilePath()
    return typeof result === 'string' ? result : ''
  } catch {
    return ''
  }
}

export interface ClipboardPasteImageOptions {
  /** Absolute path of the saved target document; null/empty for unsaved tabs. */
  documentPath: string | null
  /**
   * Absolute target resource directory. When omitted it is derived as
   * `<documentDir>/<resourceDirName>`; the editor passes the directory resolved
   * from its relative-directory base/name preferences.
   */
  resourceDir?: string | null
  /** Configured relative resource directory name (supports `${filename}`). */
  resourceDirName?: string | null
  /**
   * Persist bitmap-only clipboards directly to the resource directory. The
   * editor enables this for the folder insert action; upload/path actions keep
   * the engine's data-URL path so their existing semantics run.
   */
  saveBitmap?: boolean
}

/**
 * Resolve the clipboard image for a paste to a final on-disk path.
 *
 * Copied image files (clipboard `text/uri-list`, e.g. a file copied in the
 * Finder) keep the existing path resolution. A bitmap-only screenshot is
 * written directly by the main process into the document's own resource
 * directory under a unique name, so the engine never has to round-trip the
 * bitmap through a base64 data URL. Returns `''` when no image path is
 * available; the engine then falls back to the paste `File` / data URL.
 */
export const resolveClipboardPasteImagePath = async(
  options: ClipboardPasteImageOptions
): Promise<string> => {
  const fileReference = await guessClipboardFilePath()
  if (fileReference) return fileReference

  const { documentPath } = options
  if (!options.saveBitmap || !documentPath) return ''

  const resourceDir =
    options.resourceDir ??
    window.path.join(
      window.path.dirname(documentPath),
      resolveResourceDirectoryName(
        options.resourceDirName ?? DEFAULT_IMAGE_RESOURCE_DIR,
        documentPath
      )
    )
  const targetPath = window.path.join(resourceDir, createUniqueImageName({ extension: '.png' }))

  try {
    const result = await window.electron.clipboard.saveBitmapFile(targetPath)
    if (result?.ok) return result.path
  } catch {
    // Fall through to the DataTransfer File / data-URL paste path.
  }
  return ''
}

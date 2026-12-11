import {
  createUniqueImageName,
  resolveResourceDirectoryName,
  toPortableRelativeReference,
  DEFAULT_IMAGE_RESOURCE_DIR
} from 'common/filesystem/imageNames'

/**
 * Persist clipboard screenshots into the document's own resource directory.
 *
 * The pipeline is deliberately byte-oriented and bounded: fifty rapid pastes
 * must not each keep a base64 string, a decoded copy and an in-flight IPC
 * buffer alive at the same time. A small write queue caps the number of
 * buffers handed to `window.fileUtils.writeFile`, and every file gets a name
 * that is unique by construction (timestamp + monotonic sequence + entropy).
 * The returned reference is always a portable `/`-relative path so moving the
 * document folder keeps every image reachable.
 */

export type PastedImageInput = Uint8Array | ArrayBuffer | Blob | File | string

export interface SavedDocumentImage {
  /** Portable relative reference written into Markdown, e.g. `assets/screenshot-….png`. */
  relativeSrc: string
  /** Absolute path of the persisted file. */
  absolutePath: string
  /** Generated file name inside the resource directory. */
  fileName: string
  byteLength: number
}

export interface SaveDocumentImageOptions {
  /** Absolute path of the saved Markdown document. */
  documentPath: string
  /** Clipboard bitmap bytes, a Blob/File, or a `data:` URL. */
  image: PastedImageInput
  /** Configured relative directory name (supports `${filename}`); defaults to `assets`. */
  resourceDirName?: string | null
  /**
   * Absolute target resource directory. When omitted it is derived as
   * `<documentDir>/<resourceDirName>`; callers honoring the project-root base
   * preference pass the already-resolved directory here.
   */
  resourceDir?: string | null
  /** File name prefix; defaults to `screenshot`. */
  prefix?: string | null
  /** Optional queue injection for tests. */
  queue?: <T>(task: () => Promise<T>) => Promise<T>
}

/** Run at most `concurrency` tasks concurrently; buffers are released when each task settles. */
export const createAsyncQueue = (concurrency: number) => {
  let running = 0
  const waiting: Array<() => void> = []

  const acquire = (): Promise<void> =>
    new Promise((resolve) => {
      if (running < concurrency) {
        running += 1
        resolve()
      } else {
        waiting.push(() => {
          running += 1
          resolve()
        })
      }
    })

  const release = (): void => {
    running -= 1
    waiting.shift()?.()
  }

  return async <T>(task: () => Promise<T>): Promise<T> => {
    await acquire()
    try {
      return await task()
    } finally {
      release()
    }
  }
}

// Local-disk writes are fast; four in flight is enough to keep the editor
// responsive while bounding simultaneous image buffers and IPC payloads.
export const pastedImageWriteQueue = createAsyncQueue(4)

const MIME_EXTENSIONS: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'image/svg+xml': '.svg',
  'image/bmp': '.bmp',
  'image/x-icon': '.ico'
}

const extensionFromMime = (mime: string, fileName?: string): string => {
  const namedExt = fileName?.includes('.')
    ? `.${fileName.split('.').pop()?.toLowerCase() ?? ''}`
    : ''
  if (namedExt && /^\.[a-z0-9]{1,8}$/.test(namedExt)) return namedExt
  const normalized = mime.split(';')[0].trim().toLowerCase()
  return (
    MIME_EXTENSIONS[normalized] ??
    (normalized.startsWith('image/')
      ? `.${normalized.slice(6).replace(/[^a-z0-9]/g, '') || 'png'}`
      : '.png')
  )
}

const decodeBase64Chunked = (base64: string): Uint8Array => {
  const clean = base64.replace(/\s+/g, '')
  const chunks: Uint8Array[] = []
  // 0x4000 base64 chars is a multiple of four, so only the final chunk carries padding.
  for (let offset = 0; offset < clean.length; offset += 0x4000) {
    const piece = clean.slice(offset, offset + 0x4000)
    const binary = atob(piece)
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
    chunks.push(bytes)
  }
  const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0)
  const output = new Uint8Array(total)
  let position = 0
  for (const chunk of chunks) {
    output.set(chunk, position)
    position += chunk.byteLength
  }
  return output
}

const decodeDataUrl = (dataUrl: string): { bytes: Uint8Array; mime: string; extension: string } => {
  const match = /^data:([^;,]*)?(?:;[^,]*)?;base64,(.*)$/s.exec(dataUrl)
  if (!match) throw new Error('Unsupported image data URL')
  const mime = match[1] || 'image/png'
  return { bytes: decodeBase64Chunked(match[2]), mime, extension: extensionFromMime(mime) }
}

/** Normalize any supported clipboard payload to a single byte buffer plus its extension. */
export const imageInputToBytes = async(
  input: PastedImageInput
): Promise<{ bytes: Uint8Array; mime: string; extension: string }> => {
  if (typeof input === 'string') {
    if (!input.startsWith('data:')) throw new Error('Only data URLs can be decoded as image bytes')
    return decodeDataUrl(input)
  }
  if (input instanceof Blob) {
    const buffer = await input.arrayBuffer()
    const fileName = input instanceof File ? input.name : undefined
    const mime = input.type || 'image/png'
    return { bytes: new Uint8Array(buffer), mime, extension: extensionFromMime(mime, fileName) }
  }
  if (input instanceof ArrayBuffer)
    return { bytes: new Uint8Array(input), mime: 'image/png', extension: '.png' }
  return { bytes: input, mime: 'image/png', extension: '.png' }
}

/** True when `target` is the same path as or a descendant of `directory`. */
export const isPathWithinDirectory = (target: string, directory: string): boolean => {
  if (!target || !directory) return false
  const relative = window.path.relative(directory, target)
  if (!relative || relative === '') return true
  if (window.path.isAbsolute(relative)) return false
  return relative !== '..' && !relative.split(/[\\/]/).includes('..')
}

/** Absolute path of the document's resource directory for the configured directory name. */
export const getDocumentResourceDir = (
  documentPath: string,
  resourceDirName?: string | null
): string => {
  const dirName = resolveResourceDirectoryName(resourceDirName, documentPath)
  return window.path.join(window.path.dirname(documentPath), dirName)
}

/**
 * Persist one pasted image with a unique name under the document resource
 * directory and return the relative Markdown reference.
 */
export const saveImageToDocumentResources = async(
  options: SaveDocumentImageOptions
): Promise<SavedDocumentImage> => {
  const { documentPath, image } = options
  if (!documentPath) throw new Error('A saved document path is required to store pasted images')

  const resourceDir =
    options.resourceDir ??
    getDocumentResourceDir(documentPath, options.resourceDirName ?? DEFAULT_IMAGE_RESOURCE_DIR)
  await window.fileUtils.ensureDir(resourceDir)

  // Decode inside the bounded queue so concurrent pastes do not stack buffers.
  const run = options.queue ?? pastedImageWriteQueue
  const saved = await run(async() => {
    const decoded = await imageInputToBytes(image)
    const fileName = createUniqueImageName({
      extension: decoded.extension,
      prefix: options.prefix ?? 'screenshot'
    })
    const absolutePath = window.path.join(resourceDir, fileName)
    await window.fileUtils.writeFile(absolutePath, decoded.bytes)
    return {
      fileName,
      absolutePath,
      byteLength: decoded.bytes.byteLength
    }
  })

  const relativePath = window.path.relative(window.path.dirname(documentPath), saved.absolutePath)
  return {
    relativeSrc: toPortableRelativeReference(relativePath),
    absolutePath: saved.absolutePath,
    fileName: saved.fileName,
    byteLength: saved.byteLength
  }
}

import { mkdir, stat } from 'node:fs/promises'
import path from 'node:path'
import { copyFileWithContentHash } from '../filesystem'

/**
 * Make a styled-HTML export self-contained.
 *
 * The renderer's export HTML points local images at absolute `file://` URLs
 * anchored to the source document directory, so the exported `.html` loses
 * every picture as soon as it is moved or shared. This module copies the
 * referenced local images into an `assets/` directory next to the exported
 * HTML and rewrites the references to relative paths. Remote and `data:`
 * images are already portable and are left untouched.
 *
 * Copying reuses the streaming content-hash helper, so a 50-image export does
 * not buffer every picture in memory and identical images are deduplicated.
 */

export const DEFAULT_EXPORT_ASSETS_DIR = 'assets'

export interface ExportedImageAsset {
  /** Raw reference as it appeared in the HTML. */
  ref: string
  /** Resolved absolute filesystem path of the source image. */
  sourcePath: string
  /** Absolute path the image was copied to (or its existing location). */
  destinationPath: string
  /** Relative reference written into the exported HTML. */
  relativeRef: string
  /** False when the source already lived inside the export assets directory. */
  copied: boolean
}

export interface BundleHtmlImagesResult {
  html: string
  assets: ExportedImageAsset[]
  /** Images copied into the assets directory. */
  copiedCount: number
  /** Images reused in place because they were already inside the assets directory. */
  reusedCount: number
  /** Local references that could not be resolved to a readable file. */
  unresolvedRefs: string[]
}

export interface BundleHtmlImagesOptions {
  html: string
  /** Absolute path the exported HTML will be written to. */
  htmlFilePath: string
  /** Source Markdown directory, used to resolve bare relative references. */
  sourceDir?: string
  /** Companion directory name next to the HTML; defaults to `assets`. */
  assetsDirName?: string
  /** Copier injection for tests; defaults to the streaming content-hash copy. */
  copyAsset?: (sourcePath: string, assetsDir: string) => Promise<string>
}

// Image-bearing tags whose `src`/SVG `href` carries a raster or vector image.
const IMAGE_TAG_RE = /<(?:img|image)\b[^>]*>/gi
const TAG_ATTRIBUTE_RE = /\b(src|href|xlink:href)(\s*=\s*)(["'])([\s\S]*?)\3/gi
const CSS_URL_RE = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)'"]+))\s*\)/gi

const isRemoteOrEmbeddedRef = (ref: string): boolean =>
  /^(?:https?:|data:|blob:|mailto:|javascript:|about:|#|tel:)/i.test(ref.trim())

/** Convert a `file://` URL (including Windows drive and UNC hosts) to a filesystem path. */
export const fileUrlToFileSystemPath = (ref: string): string | null => {
  let url: URL
  try {
    url = new URL(ref)
  } catch {
    return null
  }
  if (url.protocol !== 'file:') return null
  let pathname: string
  try {
    pathname = decodeURIComponent(url.pathname)
  } catch {
    pathname = url.pathname
  }
  if (url.hostname) return `//${url.hostname}${pathname}`
  const windowsDrive = /^\/([a-z]):[\\/]/i.exec(pathname)
  if (windowsDrive) {
    // The match consumes the leading slash, drive letter, colon and separator.
    const rest = pathname.slice(windowsDrive[0].length).replace(/\//g, '\\')
    return `${windowsDrive[1]}:\\${rest}`
  }
  return pathname
}

const stripQueryAndHash = (ref: string): string => ref.split(/[?#]/)[0]

const decodeReference = (ref: string): string => {
  try {
    return decodeURIComponent(ref)
  } catch {
    return ref
  }
}

/**
 * Resolve an HTML image reference to an absolute filesystem path. Returns
 * null for remote/embedded schemes and for references that cannot be mapped
 * (e.g. a root-relative web path without a source directory).
 */
export const resolveImageRefPath = (ref: string, sourceDir?: string): string | null => {
  const trimmed = ref.trim()
  if (!trimmed || isRemoteOrEmbeddedRef(trimmed)) return null

  if (/^file:\/\//i.test(trimmed)) return fileUrlToFileSystemPath(stripQueryAndHash(trimmed))

  const withoutSuffix = stripQueryAndHash(trimmed)
  // Windows drive path (`C:\…` / `C:/…`).
  if (/^[a-z]:[\\/]/i.test(withoutSuffix)) return withoutSuffix
  // UNC path (`\\host\share\…`).
  if (/^\\\\[^\\]+\\/.test(withoutSuffix)) return withoutSuffix
  // POSIX absolute path.
  if (withoutSuffix.startsWith('/')) return withoutSuffix

  if (sourceDir) return path.resolve(sourceDir, decodeReference(withoutSuffix))
  return null
}

/** Ordered, de-duplicated image references found in tag attributes and CSS `url()`. */
export const findLocalImageRefs = (html: string): string[] => {
  const refs = new Set<string>()
  for (const tag of html.match(IMAGE_TAG_RE) ?? []) {
    for (const match of tag.matchAll(TAG_ATTRIBUTE_RE)) refs.add(match[4])
  }
  for (const match of html.matchAll(CSS_URL_RE)) {
    refs.add(match[1] ?? match[2] ?? match[3] ?? '')
  }
  return [...refs].filter((ref) => ref.trim() !== '')
}

const isInsideDirectory = (target: string, directory: string): boolean => {
  const relative = path.relative(directory, target)
  return (
    relative !== '' &&
    relative !== '..' &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  )
}

/** Rewrite every image reference whose raw value appears in `rewrites`. */
export const rewriteHtmlImageRefs = (html: string, rewrites: Map<string, string>): string => {
  const rewriteTag = (tag: string): string =>
    tag.replace(
      TAG_ATTRIBUTE_RE,
      (whole, attr: string, spacing: string, quote: string, value: string) => {
        const replacement = rewrites.get(value)
        return replacement === undefined ? whole : `${attr}${spacing}${quote}${replacement}${quote}`
      }
    )

  let result = html.replace(IMAGE_TAG_RE, rewriteTag)
  result = result.replace(
    CSS_URL_RE,
    (whole, doubleQuoted?: string, singleQuoted?: string, bare?: string) => {
      const value = doubleQuoted ?? singleQuoted ?? bare ?? ''
      const replacement = rewrites.get(value)
      if (replacement === undefined) return whole
      if (doubleQuoted !== undefined) return `url("${replacement}")`
      if (singleQuoted !== undefined) return `url('${replacement}')`
      return `url(${replacement})`
    }
  )
  return result
}

const toPosixRelative = (fromDir: string, targetPath: string): string =>
  path.relative(fromDir, targetPath).split(path.sep).join('/')

/**
 * Copy every resolvable local image next to `htmlFilePath` and rewrite the
 * export HTML to use relative references. The input HTML is never mutated.
 */
export const bundleHtmlImages = async(
  options: BundleHtmlImagesOptions
): Promise<BundleHtmlImagesResult> => {
  const { html, htmlFilePath, sourceDir, assetsDirName = DEFAULT_EXPORT_ASSETS_DIR } = options
  const exportDir = path.dirname(htmlFilePath)
  const assetsDir = path.join(exportDir, assetsDirName)
  const copyAsset = options.copyAsset ?? copyFileWithContentHash

  const rewrites = new Map<string, string>()
  const assets: ExportedImageAsset[] = []
  const unresolvedRefs: string[] = []
  let copiedCount = 0
  let reusedCount = 0

  for (const ref of findLocalImageRefs(html)) {
    const sourcePath = resolveImageRefPath(ref, sourceDir)
    if (!sourcePath) continue

    let stats
    try {
      stats = await stat(sourcePath)
    } catch {
      unresolvedRefs.push(ref)
      continue
    }
    if (!stats.isFile()) {
      unresolvedRefs.push(ref)
      continue
    }

    let destinationPath: string
    let copied: boolean
    if (isInsideDirectory(sourcePath, assetsDir)) {
      destinationPath = sourcePath
      copied = false
      reusedCount += 1
    } else {
      await mkdir(assetsDir, { recursive: true })
      destinationPath = await copyAsset(sourcePath, assetsDir)
      copied = true
      copiedCount += 1
    }

    const relativeRef = toPosixRelative(exportDir, destinationPath)
    rewrites.set(ref, relativeRef)
    assets.push({ ref, sourcePath, destinationPath, relativeRef, copied })
  }

  return {
    html: rewriteHtmlImageRefs(html, rewrites),
    assets,
    copiedCount,
    reusedCount,
    unresolvedRefs
  }
}

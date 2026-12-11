// Unique file naming for images pasted from the clipboard.
//
// Continuous screenshot pastes can overlap inside the same millisecond and
// through several in-flight writes, so a timestamp-only name (or a fixed
// `image.png`) makes later writes overwrite earlier ones. The generated name
// combines a millisecond timestamp, a process-local monotonic sequence and
// random entropy. Every segment is sanitized for all supported filesystems,
// and the result stays sortable by capture time.

export const DEFAULT_IMAGE_RESOURCE_DIR = 'assets'
export const DEFAULT_PASTE_IMAGE_PREFIX = 'screenshot'

const MAX_SEQUENCE = 100_000
const RANDOM_HEX_BYTES = 4

/** Normalize an extension from a MIME type, File name or explicit option to `.png` form. */
export const normalizeImageExtension = (extension?: string | null): string => {
  if (!extension) return '.png'
  let ext = String(extension).trim().toLowerCase()
  if (!ext) return '.png'
  if (ext.includes('/')) {
    // MIME input such as `image/jpeg` or `image/svg+xml`.
    const subtype = ext.split('/')[1].split(';')[0]
    ext = subtype === 'jpeg' ? 'jpg' : subtype.replace(/\+.*$/, '')
  }
  // Drop query/fragment noise, add the leading dot and strip characters a
  // filename cannot carry.
  ext = ext.split(/[?#]/)[0]
  if (!ext.startsWith('.')) ext = `.${ext}`
  ext = ext.replace(/[^a-z0-9.]/g, '')
  return ext.length > 1 ? ext : '.png'
}

/** Reduce one name segment to a filesystem-safe token; empty input falls back to `segment`. */
export const sanitizeNameSegment = (segment: string, fallback = 'image'): string => {
  const cleaned = String(segment ?? '')
    .replace(/[\\/:*?"<>|\0\r\n\t]+/g, '-')
    .replace(/\s+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[.-]+|[.-]+$/g, '')
    .slice(0, 80)
  return cleaned || fallback
}

const pad = (value: number, length: number): string => String(value).padStart(length, '0')

/** `YYYYMMDD-HHmmss-mmm` in local time, matching the sortable screenshot naming style. */
export const formatImageTimestamp = (timestamp: number): string => {
  const date = new Date(timestamp)
  const datePart = `${date.getFullYear()}${pad(date.getMonth() + 1, 2)}${pad(date.getDate(), 2)}`
  const timePart = `${pad(date.getHours(), 2)}${pad(date.getMinutes(), 2)}${pad(date.getSeconds(), 2)}`
  return `${datePart}-${timePart}-${pad(date.getMilliseconds(), 3)}`
}

const randomHexSuffix = (): string => {
  const cryptoGlobal = globalThis.crypto as Crypto | undefined
  if (cryptoGlobal?.getRandomValues) {
    const values = new Uint8Array(RANDOM_HEX_BYTES)
    cryptoGlobal.getRandomValues(values)
    return Array.from(values, (byte) => byte.toString(16).padStart(2, '0')).join('')
  }
  let suffix = ''
  for (let i = 0; i < RANDOM_HEX_BYTES * 2; i++)
    suffix += Math.floor(Math.random() * 16).toString(16)
  return suffix
}

export interface UniqueImageNameInput {
  /** Extension with or without leading dot (e.g. `png`, `.jpg`, `image/jpeg`). */
  extension?: string | null
  /** Filename prefix; defaults to `screenshot`. */
  prefix?: string | null
  /** Injectable clock for deterministic tests. */
  now?: () => number
  /** Injectable entropy for deterministic tests; returns a hex-ish string. */
  random?: () => string
  /** Injectable monotonic counter; defaults to a process-wide counter. */
  nextSequence?: () => number
}

let globalSequence = 0

/**
 * Build a collision-free image file name such as
 * `screenshot-20261212-013045-123-00007-a1b2c3d4.png`.
 *
 * The monotonic sequence makes repeated calls inside one process unique even
 * when the clock and random source are fixed; the timestamp keeps names
 * chronological across restarts.
 */
export const createUniqueImageName = (input: UniqueImageNameInput = {}): string => {
  const now = input.now ?? (() => Date.now())
  const nextSequence = input.nextSequence ?? (() => ++globalSequence)
  const random = input.random ?? randomHexSuffix
  const extension = normalizeImageExtension(input.extension)
  const prefix = sanitizeNameSegment(
    input.prefix ?? DEFAULT_PASTE_IMAGE_PREFIX,
    DEFAULT_PASTE_IMAGE_PREFIX
  )
  const sequence = pad(nextSequence() % MAX_SEQUENCE, 5)
  const entropy = sanitizeNameSegment(random(), '0').slice(0, 12) || '0'
  return `${prefix}-${formatImageTimestamp(now())}-${sequence}-${entropy}${extension}`
}

/** Create a name generator with its own monotonic counter (one document/session). */
export const createImageNameGenerator = (
  input: Omit<UniqueImageNameInput, 'nextSequence'> = {}
): (() => string) => {
  let sequence = 0
  return () => createUniqueImageName({ ...input, nextSequence: () => ++sequence })
}

/**
 * Resolve the configured relative image directory name. The `\${filename}`
 * placeholder expands to the document stem without its extension (the same
 * substitution the editor applies to its image preferences).
 */
export const resolveResourceDirectoryName = (
  rawName?: string | null,
  documentPath?: string | null
): string => {
  const raw = (rawName ?? '').trim() || DEFAULT_IMAGE_RESOURCE_DIR
  let name = raw
  if (documentPath) {
    const base = documentPath.split(/[\\/]/).pop() ?? ''
    const stem = base.replace(/\.[^/.]+$/, '')
    // A function replacement keeps `$` in the stem literal (a document named
    // `price$$list.md` must produce `price$$list.assets`, not `price$list.assets`).
    name = name.replace(/\$\{filename\}/g, () => stem)
  }
  const segments = name
    .split(/[\\/]/)
    .map((segment) => sanitizeNameSegment(segment, DEFAULT_IMAGE_RESOURCE_DIR))
    .filter(Boolean)
  return segments.join('/') || DEFAULT_IMAGE_RESOURCE_DIR
}

/** Convert a platform-specific relative path into a portable Markdown reference (`/` separators). */
export const toPortableRelativeReference = (relativePath: string): string =>
  relativePath.replace(/\\/g, '/').replace(/\/{2,}/g, '/')

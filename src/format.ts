/**
 * Pure, dependency-free format detection and glTF inspection.
 *
 * These helpers run both in the editor frame and in Node (`orca plugin test`), so they must not
 * import `three` or touch the DOM.
 */

export type ModelFormat = 'glb' | 'gltf' | 'obj' | 'stl' | 'ply' | 'fbx' | 'dae' | '3mf'

export const MODEL_FORMATS: readonly ModelFormat[] = [
  'glb',
  'gltf',
  'obj',
  'stl',
  'ply',
  'fbx',
  'dae',
  '3mf'
]

const FORMAT_SET: ReadonlySet<string> = new Set<string>(MODEL_FORMATS)

/** The suffixes Orca hands a bytes editor as `fileType`, e.g. `.GLB` or `glb`. */
export function normalizeFileType(fileType?: string): ModelFormat | null {
  if (!fileType) {
    return null
  }
  const normalized = fileType.trim().toLowerCase().replace(/^\.+/, '')
  return FORMAT_SET.has(normalized) ? (normalized as ModelFormat) : null
}

/** A required glTF extension this offline viewer cannot decode. */
export const DRACO_EXTENSION = 'KHR_draco_mesh_compression'
export const MESHOPT_EXTENSION = 'EXT_meshopt_compression'
export const KTX2_EXTENSION = 'KHR_texture_basisu'

const HEADER_BYTES = 4096

function asciiAt(bytes: ArrayBuffer, offset: number, length: number): string {
  if (offset < 0 || offset + length > bytes.byteLength) {
    return ''
  }
  let out = ''
  for (let index = 0; index < length; index += 1) {
    out += String.fromCharCode(new Uint8Array(bytes, offset + index, 1)[0])
  }
  return out
}

function decodeHeader(bytes: ArrayBuffer, max = HEADER_BYTES): string {
  const length = Math.min(bytes.byteLength, max)
  return new TextDecoder('utf-8', { fatal: false }).decode(new Uint8Array(bytes, 0, length))
}

function isZipArchive(bytes: ArrayBuffer): boolean {
  return (
    bytes.byteLength >= 4 &&
    asciiAt(bytes, 0, 2) === 'PK' &&
    (asciiAt(bytes, 2, 2) === '\u0003\u0004' ||
      asciiAt(bytes, 2, 2) === '\u0005\u0006' ||
      asciiAt(bytes, 2, 2) === '\u0007\u0008')
  )
}

/** Binary STL: 80-byte header, a little-endian triangle count, then 50 bytes per triangle. */
function isBinaryStl(bytes: ArrayBuffer): boolean {
  if (bytes.byteLength < 84) {
    return false
  }
  const triangles = new DataView(bytes).getUint32(80, true)
  return triangles > 0 && 84 + triangles * 50 === bytes.byteLength
}

function looksLikeObj(bytes: ArrayBuffer): boolean {
  const text = decodeHeader(bytes, 64 * 1024)
  let hasVertex = false
  let hasFace = false
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trimStart()
    if (trimmed.startsWith('v ')) {
      hasVertex = true
    } else if (trimmed.startsWith('f ')) {
      hasFace = true
    }
    if (hasVertex && hasFace) {
      return true
    }
  }
  return false
}

/**
 * The model format of a file: its declared suffix when it is one we open, else the format its
 * first bytes identify. Null when neither says anything useful.
 */
export function detectModelFormat(bytes: ArrayBuffer, fileType?: string): ModelFormat | null {
  const declared = normalizeFileType(fileType)
  if (declared) {
    return declared
  }
  if (!bytes || bytes.byteLength === 0) {
    return null
  }
  if (asciiAt(bytes, 0, 4) === 'glTF') {
    return 'glb'
  }
  if (isZipArchive(bytes)) {
    return '3mf'
  }
  const head = decodeHeader(bytes, 1024)
  if (head.startsWith('Kaydara FBX Binary')) {
    return 'fbx'
  }
  if (head.startsWith('ply\n') || head.startsWith('ply\r\n') || head.startsWith('ply ')) {
    return 'ply'
  }
  if (isBinaryStl(bytes)) {
    return 'stl'
  }
  const withoutBom = head.replace(/^\uFEFF/, '')
  const trimmed = withoutBom.trimStart()
  if (trimmed.startsWith('{')) {
    if (/"[A-Za-z]*asset[A-Za-z]*"\s*:/.test(trimmed)) {
      return 'gltf'
    }
  }
  if (head.slice(0, 1024).includes('<COLLADA')) {
    return 'dae'
  }
  if (/^solid\s/i.test(trimmed) && /\b(facet|endsolid)\b/.test(decodeHeader(bytes, 64 * 1024))) {
    return 'stl'
  }
  if (looksLikeObj(bytes)) {
    return 'obj'
  }
  return null
}

const END_HEADER = 'end_header'
const LF = 0x0a
const CR = 0x0d

function isHeaderSpace(byte: number): boolean {
  return byte === 0x20 || byte === 0x09
}

/** ASCII lowercase, so the marker matches the same way the old `/i` regex did. */
function lowerByte(byte: number): number {
  return byte >= 0x41 && byte <= 0x5a ? byte + 0x20 : byte
}

/**
 * The byte offset of the `end_header` line inside a PLY file, or -1.
 *
 * The marker is searched for in the raw bytes across the **whole** buffer, because a PLY header
 * may legitimately carry megabytes of `comment` lines before `element face` / `end_header`; only
 * the header slice itself is ever decoded as text. The scan is bounded by the buffer length, so
 * a file without a header simply costs one pass. A marker must start a line (only whitespace
 * before it) and be followed by whitespace or the end of the file, so the word inside a
 * `comment` line never ends the header early.
 */
function findPlyEndHeader(view: Uint8Array): number {
  const first = END_HEADER.charCodeAt(0)
  for (let index = 0; index + END_HEADER.length <= view.byteLength; index += 1) {
    // Cheap reject before the per-character comparison.
    if (lowerByte(view[index]) !== first) {
      continue
    }
    let atLineStart = true
    for (let back = index - 1; back >= 0; back -= 1) {
      const byte = view[back]
      if (byte === LF || byte === CR) {
        break
      }
      if (!isHeaderSpace(byte)) {
        atLineStart = false
        break
      }
    }
    if (!atLineStart) {
      continue
    }
    let matches = true
    for (let offset = 0; offset < END_HEADER.length; offset += 1) {
      if (lowerByte(view[index + offset]) !== END_HEADER.charCodeAt(offset)) {
        matches = false
        break
      }
    }
    if (!matches) {
      continue
    }
    const next = view[index + END_HEADER.length]
    if (next !== undefined && next !== LF && next !== CR && !isHeaderSpace(next)) {
      continue
    }
    return index
  }
  return -1
}

/**
 * The number of faces a PLY header declares (`element face <N>`), or null when the header does
 * not say (a broken header, or a file too short to contain one).
 *
 * PLY files with per-face texture coordinates or colours produce *non-indexed* Three.js
 * geometry, so `geometry.index` alone cannot tell a face-bearing mesh from a point cloud.
 */
export function plyFaceCount(bytes: ArrayBuffer): number | null {
  if (!bytes || bytes.byteLength === 0) {
    return null
  }
  const view = new Uint8Array(bytes)
  const marker = findPlyEndHeader(view)
  if (marker < 0) {
    return null
  }
  let lineEnd = marker
  while (lineEnd < view.byteLength && view[lineEnd] !== LF && view[lineEnd] !== CR) {
    lineEnd += 1
  }
  const header = new TextDecoder('utf-8', { fatal: false }).decode(view.subarray(0, lineEnd))
  const match = /^\s*element\s+face\s+(\d+)\b/im.exec(header)
  if (!match) {
    return null
  }
  const count = Number.parseInt(match[1], 10)
  return Number.isFinite(count) ? count : null
}

export type GltfInspection = {
  valid: boolean
  hasExternalBuffers: boolean
  externalBufferUris: string[]
  hasExternalImages: boolean
  externalImageUris: string[]
  extensionsRequired: string[]
  error?: string
}

type GltfJson = {
  asset?: unknown
  buffers?: { uri?: unknown }[]
  images?: { uri?: unknown }[]
  extensionsRequired?: unknown
  extensionsUsed?: unknown
}

const EMPTY_INSPECTION: GltfInspection = {
  valid: false,
  hasExternalBuffers: false,
  externalBufferUris: [],
  hasExternalImages: false,
  externalImageUris: [],
  extensionsRequired: []
}

function isExternalUri(uri: unknown): uri is string {
  return typeof uri === 'string' && uri.length > 0 && !/^(?:data:|blob:)/i.test(uri)
}

/** Reads a `.gltf` JSON file before it reaches `GLTFLoader`, so the editor can explain itself. */
export function inspectGltfJson(text: string): GltfInspection {
  let json: GltfJson
  try {
    json = JSON.parse(text) as GltfJson
  } catch (error) {
    return { ...EMPTY_INSPECTION, error: error instanceof Error ? error.message : String(error) }
  }
  if (!json || typeof json !== 'object' || Array.isArray(json)) {
    return { ...EMPTY_INSPECTION, error: 'not a JSON object' }
  }
  if (!json.asset || typeof json.asset !== 'object') {
    return { ...EMPTY_INSPECTION, error: 'missing "asset"' }
  }
  const bufferUris = (Array.isArray(json.buffers) ? json.buffers : [])
    .map((buffer) => buffer?.uri)
    .filter(isExternalUri)
  const imageUris = (Array.isArray(json.images) ? json.images : [])
    .map((image) => image?.uri)
    .filter(isExternalUri)
  const extensionsRequired = Array.isArray(json.extensionsRequired)
    ? json.extensionsRequired.filter((name): name is string => typeof name === 'string')
    : []
  return {
    valid: true,
    hasExternalBuffers: bufferUris.length > 0,
    externalBufferUris: bufferUris,
    hasExternalImages: imageUris.length > 0,
    externalImageUris: imageUris,
    extensionsRequired
  }
}

const SIZE_UNITS = ['B', 'KB', 'MB', 'GB', 'TB'] as const

/** `1024` -> `1.0 KB`, `1536` -> `1.5 KB`, `1048576` -> `1.0 MB`. */
export function formatByteSize(bytes: number): string {
  const value = Number.isFinite(bytes) ? Math.max(0, bytes) : 0
  if (value < 1024) {
    return `${Math.round(value)} B`
  }
  let scaled = value
  let unit = 0
  while (scaled >= 1024 && unit < SIZE_UNITS.length - 1) {
    scaled /= 1024
    unit += 1
  }
  const digits = scaled >= 100 ? 0 : 1
  return `${scaled.toFixed(digits)} ${SIZE_UNITS[unit]}`
}

/** `12345` -> `12,345`, locale-independent so it is stable in tests. */
export function formatCount(count: number): string {
  const value = Number.isFinite(count) ? Math.round(count) : 0
  const sign = value < 0 ? '-' : ''
  return sign + String(Math.abs(value)).replace(/\B(?=(\d{3})+(?!\d))/g, ',')
}

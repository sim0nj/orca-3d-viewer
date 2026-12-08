/**
 * Model loading: every supported format goes through a Three.js parser, completely offline.
 *
 * Nothing here touches the network. `.gltf` files with external buffers are refused with an
 * actionable message (Orca's sandbox cannot read sibling files), external textures are replaced
 * by a neutral pixel so the geometry still renders, and embedded `data:` URIs are turned into
 * `blob:` URLs that the frame's `connect-src` policy allows.
 */

import * as THREE from 'three'
import { ColladaLoader } from 'three/addons/loaders/ColladaLoader.js'
import { FBXLoader } from 'three/addons/loaders/FBXLoader.js'
import { GLTFLoader, type GLTF } from 'three/addons/loaders/GLTFLoader.js'
import { OBJLoader } from 'three/addons/loaders/OBJLoader.js'
import { PLYLoader } from 'three/addons/loaders/PLYLoader.js'
import { STLLoader } from 'three/addons/loaders/STLLoader.js'
import { ThreeMFLoader } from 'three/addons/loaders/3MFLoader.js'
import {
  DRACO_EXTENSION,
  MESHOPT_EXTENSION,
  KTX2_EXTENSION,
  inspectGltfJson,
  plyFaceCount,
  type ModelFormat
} from '../../src/format.ts'
import type { MessageKey } from '../../src/i18n.ts'

export type SceneStats = {
  meshes: number
  triangles: number
  vertices: number
  points: number
  lines: number
  materials: number
  textures: number
  animations: number
  nodes: number
  /** The model's real size, measured before it was recentred on the grid. */
  dimensions: { x: number; y: number; z: number }
  byteLength: number
}

export type SceneNodeInfo = {
  id: string
  name: string
  type: string
  visible: boolean
  triangles: number
  vertices: number
  children: SceneNodeInfo[]
}

export type LoadedModel = {
  /** The recentred container: XZ centred on the origin, its bottom on `y = 0`. */
  root: THREE.Group
  animations: THREE.AnimationClip[]
  stats: SceneStats
  hierarchy: SceneNodeInfo[]
  warnings: MessageKey[]
  /** How many external textures were replaced with the neutral pixel. */
  externalTextureCount: number
  /** Blob URLs this model created; the viewer revokes them on dispose. */
  blobUrls: string[]
}

/** A load failure with a translatable message and optional detail (file names, parser text). */
export class ModelLoadError extends Error {
  readonly messageKey: MessageKey
  readonly detail?: string
  readonly format?: ModelFormat

  constructor(messageKey: MessageKey, detail?: string, format?: ModelFormat) {
    super(detail ? `${messageKey}: ${detail}` : messageKey)
    this.name = 'ModelLoadError'
    this.messageKey = messageKey
    this.detail = detail
    this.format = format
  }
}

/**
 * A 1x1 neutral grey PNG (`#808080FF`), returned for textures the file keeps in sibling files.
 *
 * The bytes are a real PNG: signature, IHDR, one zlib `IDAT` chunk and an IEND chunk, all with
 * valid CRC32 checksums (checked in `build/test/loaders.test.mjs`). It is only used through a
 * tracked `blob:` URL, never as a `data:` URL the frame's CSP would have to allow.
 */
export const NEUTRAL_PIXEL_MIME = 'image/png'
export const NEUTRAL_PIXEL_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNoaGj4DwAFhAKAU5N0NgAAAABJRU5ErkJggg=='
export const NEUTRAL_PIXEL = `data:${NEUTRAL_PIXEL_MIME};base64,${NEUTRAL_PIXEL_BASE64}`

const UNSUPPORTED_EXTENSIONS: readonly string[] = [DRACO_EXTENSION, MESHOPT_EXTENSION, KTX2_EXTENSION]

type ParsedScene = {
  object: THREE.Object3D
  animations: THREE.AnimationClip[]
}

type TextureStubs = { count: number; declared: number; urls: Set<string> }

/** Blob URLs a single load created, with the caches that keep duplicate URIs sharing one URL. */
export type BlobRegistry = {
  urls: string[]
  dataUriCache: Map<string, string>
  neutralUrl: string | null
}

export function createBlobRegistry(): BlobRegistry {
  return { urls: [], dataUriCache: new Map(), neutralUrl: null }
}

function hexValue(code: number): number {
  if (code >= 0x30 && code <= 0x39) return code - 0x30
  if (code >= 0x41 && code <= 0x46) return code - 0x37
  if (code >= 0x61 && code <= 0x66) return code - 0x57
  return -1
}

/** The MIME type of a `data:` URI, `application/octet-stream` when the URI does not say. */
export function dataUriMime(uri: string): string {
  const comma = uri.indexOf(',')
  if (comma < 0) {
    return 'application/octet-stream'
  }
  const meta = uri.slice(uri.startsWith('data:') ? 5 : 0, comma)
  return meta.split(';')[0] || 'application/octet-stream'
}

/**
 * The payload of a base64 `data:` URI as `atob` accepts it.
 *
 * A base64 payload is allowed to carry URL percent-escapes (`%3D` for `=`, `%2B` for `+`,
 * `%2F` for `/`, `%0A` for a line break), so `atob(payload)` fails on data the browser itself
 * would have produced. `%XX` is decoded first, and ASCII whitespace is stripped, which base64
 * decoders ignore anyway.
 */
function base64Payload(payload: string): string {
  let text = payload
  if (text.includes('%')) {
    try {
      text = decodeURIComponent(text)
    } catch {
      // Not valid UTF-8 escapes (for example `%FF`); decode each escape as one raw byte instead.
      text = text.replace(/%([0-9a-fA-F]{2})/g, (_match, hex: string) =>
        String.fromCharCode(Number.parseInt(hex, 16))
      )
    }
  }
  return text.replace(/[\t\n\f\r ]+/g, '')
}

/**
 * Decodes a `data:` URI into bytes *without* ever treating binary payloads as text.
 *
 * `decodeURIComponent` walks UTF-8 code points and rejects or rewrites lone bytes such as
 * `%00%FF`, which corrupts binary payloads. Here each `%XX` becomes one raw byte, and literal
 * characters are UTF-8 encoded as a run, so both forms round-trip exactly.
 */
export function dataUriToBytes(uri: string): Uint8Array {
  const comma = uri.indexOf(',')
  if (comma < 0) {
    return new Uint8Array(0)
  }
  const meta = uri.slice(uri.startsWith('data:') ? 5 : 0, comma)
  const payload = uri.slice(comma + 1)
  if (/;base64/i.test(meta)) {
    const binary = atob(base64Payload(payload))
    const out = new Uint8Array(binary.length)
    for (let index = 0; index < binary.length; index += 1) {
      out[index] = binary.charCodeAt(index)
    }
    return out
  }
  const encoder = new TextEncoder()
  const chunks: Uint8Array[] = []
  let literal = ''
  const flush = (): void => {
    if (literal) {
      chunks.push(encoder.encode(literal))
      literal = ''
    }
  }
  for (let index = 0; index < payload.length; index += 1) {
    const char = payload[index]
    if (char === '%' && index + 2 < payload.length) {
      const high = hexValue(payload.charCodeAt(index + 1))
      const low = hexValue(payload.charCodeAt(index + 2))
      if (high >= 0 && low >= 0) {
        flush()
        chunks.push(new Uint8Array([(high << 4) | low]))
        index += 2
        continue
      }
    }
    literal += char
  }
  flush()
  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0)
  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.length
  }
  return out
}

/** Creates (and tracks) one `blob:` URL for bytes; the viewer revokes it on dispose. */
function blobUrlForBytes(bytes: Uint8Array, mime: string, registry: BlobRegistry): string {
  // Copy into a fresh Uint8Array so the Blob owns a plain ArrayBuffer (and not a view into
  // memory the caller may still change).
  const copy = new Uint8Array(bytes)
  const url = URL.createObjectURL(new Blob([copy.buffer], { type: mime }))
  registry.urls.push(url)
  return url
}

/** Memoised per load, so a `data:` URI used twice creates exactly one blob URL. */
export function blobUrlForDataUri(uri: string, registry: BlobRegistry): string {
  const cached = registry.dataUriCache.get(uri)
  if (cached) {
    return cached
  }
  const url = blobUrlForBytes(dataUriToBytes(uri), dataUriMime(uri), registry)
  registry.dataUriCache.set(uri, url)
  return url
}

/** The single neutral-pixel blob URL a load uses for every texture it has to replace. */
export function neutralPixelUrl(registry: BlobRegistry): string {
  if (!registry.neutralUrl) {
    registry.neutralUrl = blobUrlForBytes(dataUriToBytes(NEUTRAL_PIXEL), NEUTRAL_PIXEL_MIME, registry)
  }
  return registry.neutralUrl
}

/**
 * The `LoadingManager` shared by GLB, glTF, FBX and DAE. It turns every embedded `data:` URI
 * into a tracked `blob:` URL (so the frame's CSP never sees one) and every sibling-file URI
 * into the neutral pixel, counting how many textures the file expected to load from disk.
 */
export function createTextureStubManager(stubs: TextureStubs, registry: BlobRegistry): THREE.LoadingManager {
  const manager = new THREE.LoadingManager()
  manager.setURLModifier((url: string) => {
    if (!url) {
      return url
    }
    if (/^data:/i.test(url)) {
      return blobUrlForDataUri(url, registry)
    }
    if (/^blob:/i.test(url)) {
      return url
    }
    if (!stubs.urls.has(url)) {
      stubs.urls.add(url)
      stubs.count += 1
    }
    return neutralPixelUrl(registry)
  })
  return manager
}

export function revokeBlobUrls(urls: readonly string[]): void {
  for (const url of urls) {
    try {
      URL.revokeObjectURL(url)
    } catch {
      // Already revoked or never created in this realm.
    }
  }
}

/**
 * Frees every GPU resource under `object`: geometries, materials and textures (deduplicated,
 * because glTF meshes share them), skinned meshes' baked bone textures, and any `ImageBitmap`
 * the browser allocated for a texture.
 */
export function disposeObject(object: THREE.Object3D): void {
  const geometries = new Set<THREE.BufferGeometry>()
  const materials = new Set<THREE.Material>()
  const textures = new Set<THREE.Texture>()
  const instanced: THREE.InstancedMesh[] = []
  object.traverse((node) => {
    const mesh = node as THREE.Mesh & {
      isSkinnedMesh?: boolean
      skeleton?: { boneTexture?: THREE.Texture | null }
    }
    if (mesh.geometry) {
      geometries.add(mesh.geometry)
    }
    // InstancedMesh keeps its own per-instance GPU buffers (`instanceMatrix`, `instanceColor`)
    // outside the geometry; only `dispose()` frees them.
    if ((mesh as unknown as THREE.InstancedMesh).isInstancedMesh) {
      instanced.push(mesh as unknown as THREE.InstancedMesh)
    }
    if (mesh.isSkinnedMesh && mesh.skeleton?.boneTexture) {
      textures.add(mesh.skeleton.boneTexture)
    }
    const material = mesh.material
    for (const entry of Array.isArray(material) ? material : material ? [material] : []) {
      const candidate = entry as THREE.Material
      materials.add(candidate)
      for (const value of Object.values(candidate)) {
        if (value && (value as THREE.Texture).isTexture) {
          textures.add(value as THREE.Texture)
        }
      }
    }
  })
  for (const geometry of geometries) {
    geometry.dispose()
  }
  for (const mesh of instanced) {
    mesh.dispose()
  }
  for (const material of materials) {
    material.dispose()
  }
  for (const texture of textures) {
    texture.dispose()
    const image = texture.image as unknown
    if (typeof ImageBitmap !== 'undefined' && image instanceof ImageBitmap) {
      try {
        image.close()
      } catch {
        // Already closed by another texture sharing the bitmap.
      }
    }
  }
}

function toModelLoadError(error: unknown, format: ModelFormat): ModelLoadError {
  if (error instanceof ModelLoadError) {
    return error
  }
  const detail = error instanceof Error ? error.message : String(error)
  return new ModelLoadError('error.parse', detail, format)
}

function checkRequiredExtensions(extensions: readonly string[]): void {
  for (const extension of extensions) {
    if (UNSUPPORTED_EXTENSIONS.includes(extension)) {
      throw new ModelLoadError('error.draco', extension)
    }
  }
}

/** The JSON chunk of a binary glTF, or null when the file is not a GLB. */
export function readGlbJson(bytes: ArrayBuffer): string | null {
  if (bytes.byteLength < 20) {
    return null
  }
  const view = new DataView(bytes)
  if (view.getUint32(0, true) !== 0x46546c67) {
    return null
  }
  const jsonLength = view.getUint32(12, true)
  if (jsonLength === 0 || 20 + jsonLength > bytes.byteLength) {
    return null
  }
  return new TextDecoder('utf-8', { fatal: false }).decode(new Uint8Array(bytes, 20, jsonLength))
}

type GltfLikeUri = { uri?: unknown }

/**
 * Turns embedded `data:` URIs in the glTF JSON into tracked `blob:` URLs, so the frame's
 * `connect-src` never sees one and a large base64 buffer is not handed to `fetch` twice.
 */
function rewriteDataUris(
  json: { buffers?: GltfLikeUri[]; images?: GltfLikeUri[] },
  registry: BlobRegistry
): void {
  for (const holder of [...(json.buffers ?? []), ...(json.images ?? [])]) {
    if (typeof holder?.uri === 'string' && /^data:/i.test(holder.uri)) {
      holder.uri = blobUrlForDataUri(holder.uri, registry)
    }
  }
}

async function loadGlb(
  bytes: ArrayBuffer,
  stubs: TextureStubs,
  registry: BlobRegistry,
  warnings: MessageKey[]
): Promise<ParsedScene> {
  const json = readGlbJson(bytes)
  if (json) {
    const inspection = inspectGltfJson(json)
    if (inspection.valid) {
      checkRequiredExtensions(inspection.extensionsRequired)
      if (inspection.hasExternalBuffers) {
        throw new ModelLoadError('error.externalBuffers', inspection.externalBufferUris.join(', '))
      }
      if (inspection.hasExternalImages) {
        warnings.push('warning.externalTextures')
        stubs.declared += inspection.externalImageUris.length
      }
    }
  }
  // GLB data: URIs (images, or a buffer written inline) reach the shared LoadingManager, which
  // rewrites them to blob: URLs; no extra JSON pass is needed.
  const loader = new GLTFLoader(createTextureStubManager(stubs, registry))
  const gltf = await new Promise<GLTF>((resolve, reject) => {
    loader.parse(bytes, '', resolve, reject)
  })
  return { object: gltf.scene, animations: gltf.animations ?? [] }
}

async function loadGltfText(
  bytes: ArrayBuffer,
  stubs: TextureStubs,
  registry: BlobRegistry,
  warnings: MessageKey[]
): Promise<ParsedScene> {
  const text = new TextDecoder('utf-8', { fatal: false }).decode(new Uint8Array(bytes))
  const inspection = inspectGltfJson(text)
  if (!inspection.valid) {
    throw new ModelLoadError('error.parse', inspection.error)
  }
  checkRequiredExtensions(inspection.extensionsRequired)
  if (inspection.hasExternalBuffers) {
    throw new ModelLoadError('error.externalBuffers', inspection.externalBufferUris.join(', '))
  }
  if (inspection.hasExternalImages) {
    warnings.push('warning.externalTextures')
    stubs.declared += inspection.externalImageUris.length
  }
  const json = JSON.parse(text) as { buffers?: GltfLikeUri[]; images?: GltfLikeUri[] }
  rewriteDataUris(json, registry)
  const loader = new GLTFLoader(createTextureStubManager(stubs, registry))
  const gltf = await new Promise<GLTF>((resolve, reject) => {
    loader.parse(JSON.stringify(json), '', resolve, reject)
  })
  return { object: gltf.scene, animations: gltf.animations ?? [] }
}

function defaultMaterial(vertexColors: boolean): THREE.MeshStandardMaterial {
  return new THREE.MeshStandardMaterial({
    color: 0xb9c3cf,
    roughness: 0.45,
    metalness: 0.15,
    vertexColors
  })
}

function loadStl(bytes: ArrayBuffer, warnings: MessageKey[]): ParsedScene {
  const geometry = new STLLoader().parse(bytes)
  if (!geometry.getAttribute('normal')) {
    geometry.computeVertexNormals()
    warnings.push('warning.normals')
  }
  const mesh = new THREE.Mesh(
    geometry,
    defaultMaterial(geometry.hasAttribute('color'))
  )
  mesh.name = 'stl'
  return { object: mesh, animations: [] }
}

function loadObj(bytes: ArrayBuffer, warnings: MessageKey[]): ParsedScene {
  const text = new TextDecoder('utf-8', { fatal: false }).decode(new Uint8Array(bytes))
  if (/^\s*mtllib\s+\S+/m.test(text)) {
    warnings.push('warning.objMaterials')
  }
  const group = new OBJLoader().parse(text)
  group.traverse((node) => {
    const mesh = node as THREE.Mesh
    if (!mesh.isMesh) {
      return
    }
    const materials = Array.isArray(mesh.material) ? mesh.material : [mesh.material]
    const converted = materials.map((material) => {
      const source = material as THREE.MeshPhongMaterial | undefined
      const legacy = source as (THREE.MeshPhongMaterial & { isMeshLambertMaterial?: boolean }) | undefined
      if (source && (source.isMeshPhongMaterial || legacy?.isMeshLambertMaterial)) {
        return new THREE.MeshStandardMaterial({
          name: source.name,
          color: source.color?.clone() ?? new THREE.Color(0xb9c3cf),
          map: source.map ?? null,
          roughness: 0.45,
          metalness: 0.15,
          vertexColors: Boolean(source.vertexColors),
          side: source.side,
          transparent: source.transparent,
          opacity: source.opacity
        })
      }
      return material
    })
    mesh.material = Array.isArray(mesh.material) ? converted : converted[0]
  })
  return { object: group, animations: [] }
}

function loadPly(bytes: ArrayBuffer): ParsedScene {
  const geometry = new PLYLoader().parse(bytes)
  if (!geometry.getAttribute('normal')) {
    geometry.computeVertexNormals()
  }
  // A PLY may carry faces in its header but produce *non-indexed* geometry (per-face texture
  // coordinates or colours force `toNonIndexed()`), so the index alone cannot tell a mesh from
  // a point cloud. The header's `element face` count is authoritative when it is present.
  const faceCount = plyFaceCount(bytes)
  const positions = geometry.getAttribute('position')?.count ?? 0
  const indexedFaces = geometry.index !== null && geometry.index.count > 0
  const meshFaces =
    faceCount === null ? indexedFaces : faceCount > 0 && positions >= 3
  const vertexColors = geometry.hasAttribute('color')
  if (meshFaces) {
    const mesh = new THREE.Mesh(geometry, defaultMaterial(vertexColors))
    mesh.name = 'ply'
    return { object: mesh, animations: [] }
  }
  geometry.computeBoundingSphere()
  const radius = geometry.boundingSphere?.radius ?? 1
  const material = new THREE.PointsMaterial({
    color: vertexColors ? 0xffffff : 0xb9c3cf,
    size: Math.max(radius * 0.006, 1e-4),
    sizeAttenuation: true,
    vertexColors
  })
  const points = new THREE.Points(geometry, material)
  points.name = 'ply-points'
  return { object: points, animations: [] }
}

function loadFbx(bytes: ArrayBuffer, stubs: TextureStubs, registry: BlobRegistry): ParsedScene {
  const loader = new FBXLoader(createTextureStubManager(stubs, registry))
  const object = loader.parse(bytes, '')
  return { object, animations: object.animations ?? [] }
}

function loadCollada(bytes: ArrayBuffer, stubs: TextureStubs, registry: BlobRegistry): ParsedScene {
  const text = new TextDecoder('utf-8', { fatal: false }).decode(new Uint8Array(bytes))
  const loader = new ColladaLoader(createTextureStubManager(stubs, registry))
  const collada = loader.parse(text, '')
  if (!collada) {
    throw new ModelLoadError('error.parse', 'COLLADA document could not be parsed')
  }
  // Animated nodes carry their clips on the scene, where three keeps them now.
  const animations = ((collada.scene as THREE.Scene & { animations?: THREE.AnimationClip[] }).animations ?? [])
  return { object: collada.scene, animations }
}

function loadThreeMf(bytes: ArrayBuffer): ParsedScene {
  const group = new ThreeMFLoader().parse(bytes)
  return { object: group, animations: [] }
}

/** Collects counts and the model's real size from the freshly parsed scene. */
function measure(root: THREE.Object3D, byteLength: number, animations: number): SceneStats {
  const box = new THREE.Box3().setFromObject(root)
  const size = box.isEmpty() ? new THREE.Vector3() : box.getSize(new THREE.Vector3())
  const stats: SceneStats = {
    meshes: 0,
    triangles: 0,
    vertices: 0,
    points: 0,
    lines: 0,
    materials: 0,
    textures: 0,
    animations,
    nodes: 0,
    dimensions: {
      x: Number.isFinite(size.x) ? size.x : 0,
      y: Number.isFinite(size.y) ? size.y : 0,
      z: Number.isFinite(size.z) ? size.z : 0
    },
    byteLength
  }
  const materials = new Set<THREE.Material>()
  const textures = new Set<THREE.Texture>()

  root.traverse((node) => {
    stats.nodes += 1
    const geometry = (node as THREE.Mesh).geometry
    const position = geometry?.getAttribute?.('position')
    if (node instanceof THREE.Mesh) {
      stats.meshes += 1
      stats.vertices += position?.count ?? 0
      const index = geometry?.index
      stats.triangles += index ? Math.floor(index.count / 3) : Math.floor((position?.count ?? 0) / 3)
    } else if (node instanceof THREE.Points) {
      stats.points += position?.count ?? 0
    } else if (node instanceof THREE.Line || node instanceof THREE.LineSegments) {
      stats.lines += 1
    }
    const material = (node as THREE.Mesh).material
    for (const entry of Array.isArray(material) ? material : material ? [material] : []) {
      materials.add(entry as THREE.Material)
      for (const value of Object.values(entry as THREE.Material)) {
        if (value && (value as THREE.Texture).isTexture) {
          textures.add(value as THREE.Texture)
        }
      }
    }
  })

  stats.materials = materials.size
  stats.textures = textures.size
  return stats
}

/** A node tree the inspector can draw, with per-node triangle counts. */
function collectHierarchy(root: THREE.Object3D): SceneNodeInfo[] {
  const visit = (node: THREE.Object3D): SceneNodeInfo => {
    const geometry = (node as THREE.Mesh).geometry
    const position = geometry?.getAttribute?.('position')
    const index = geometry?.index
    const isMesh = node instanceof THREE.Mesh
    return {
      id: node.uuid,
      name: node.name || node.type,
      type: node.type,
      visible: node.visible,
      triangles: isMesh ? (index ? Math.floor(index.count / 3) : Math.floor((position?.count ?? 0) / 3)) : 0,
      vertices: position?.count ?? 0,
      children: node.children.map(visit)
    }
  }
  return root.children.map(visit)
}

/** Centres the model on XZ and puts its lowest point on the grid, `y = 0`. */
function recenter(root: THREE.Group): void {
  const box = new THREE.Box3().setFromObject(root)
  if (box.isEmpty()) {
    return
  }
  const center = box.getCenter(new THREE.Vector3())
  root.position.set(-center.x, -box.min.y, -center.z)
}

/**
 * Loads one model and returns it ready for the viewer: recentred, measured, with its node tree,
 * warnings and any blob URLs it created.
 */
export async function loadModel(bytes: ArrayBuffer, format: ModelFormat): Promise<LoadedModel> {
  const stubs: TextureStubs = { count: 0, declared: 0, urls: new Set<string>() }
  const registry = createBlobRegistry()
  const warnings: MessageKey[] = []
  let parsed: ParsedScene
  try {
    switch (format) {
      case 'glb':
        parsed = await loadGlb(bytes, stubs, registry, warnings)
        break
      case 'gltf':
        parsed = await loadGltfText(bytes, stubs, registry, warnings)
        break
      case 'stl':
        parsed = loadStl(bytes, warnings)
        break
      case 'obj':
        parsed = loadObj(bytes, warnings)
        break
      case 'ply':
        parsed = loadPly(bytes)
        break
      case 'fbx':
        parsed = loadFbx(bytes, stubs, registry)
        break
      case 'dae':
        parsed = loadCollada(bytes, stubs, registry)
        break
      case '3mf':
        parsed = loadThreeMf(bytes)
        break
      default:
        throw new ModelLoadError('app.unsupported')
    }
  } catch (error) {
    revokeBlobUrls(registry.urls)
    throw toModelLoadError(error, format)
  }

  if (stubs.count > 0 && !warnings.includes('warning.externalTextures')) {
    warnings.push('warning.externalTextures')
  }

  const root = new THREE.Group()
  root.name = 'model'
  root.add(parsed.object)
  // Measuring, walking the hierarchy or recentring can throw on pathological files. The parsed
  // objects and their blob URLs already exist by then, so they are freed on the way out.
  try {
    const stats = measure(root, bytes.byteLength, parsed.animations.length)
    const hierarchy = collectHierarchy(root)
    recenter(root)
    if (stats.meshes === 0 && stats.points === 0 && stats.lines === 0) {
      throw new ModelLoadError('error.noGeometry', undefined, format)
    }
    return {
      root,
      animations: parsed.animations,
      stats,
      hierarchy,
      warnings,
      externalTextureCount: Math.max(stubs.count, stubs.declared),
      blobUrls: registry.urls
    }
  } catch (error) {
    disposeObject(root)
    revokeBlobUrls(registry.urls)
    throw toModelLoadError(error, format)
  }
}

export { checkRequiredExtensions }

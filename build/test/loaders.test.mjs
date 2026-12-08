/**
 * Real Three.js parser checks, run by `build.mjs` with `node --test` while `build/node_modules`
 * still exists, and again by `orca plugin test` where `three` is not installed.
 *
 * With `STRICT_THREE_TESTS=1` (the build gate) a missing `three` fails loudly instead of
 * skipping, so the build can never go green with the parser tests quietly disabled. Every fixture
 * is built in this file: no user path and no file on disk is required.
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Buffer } from 'node:buffer'
import { inflateSync } from 'node:zlib'

let capturedThree = null
// `orca plugin test` runs plugin sources with a resolver that only accepts relative imports and
// "orca"; three is not bundled into the plugin, so the parser suite cannot run there. The build
// gate sets STRICT_THREE_TESTS=1 and runs under plain Node, where three is importable.
const underOrcaPluginTest = Boolean(process.env.ORCA_PLUGIN_TEST_ROOT)
if (!underOrcaPluginTest || process.env.STRICT_THREE_TESTS === '1') {
  try {
    capturedThree = await import('three')
  } catch {
    capturedThree = null
  }
}

if (capturedThree === null) {
  if (process.env.STRICT_THREE_TESTS === '1') {
    throw new Error(
      'STRICT_THREE_TESTS=1: the three package must be importable for the loader tests ' +
        '(run `npm install` in build/ before building)'
    )
  }
  test('three.js loader tests skipped: three is not installed (run build/build.mjs)', { skip: true }, () => {})
} else {
  // three's loaders touch a few browser globals; Node needs stand-ins so the parsers run here.
  if (typeof globalThis.self === 'undefined') {
    globalThis.self = globalThis
  }
  if (typeof globalThis.ProgressEvent === 'undefined') {
    globalThis.ProgressEvent = class ProgressEvent {
      constructor(type, init = {}) {
        this.type = type
        this.lengthComputable = Boolean(init.lengthComputable)
        this.loaded = init.loaded ?? 0
        this.total = init.total ?? 0
      }
    }
  }

  const THREE = capturedThree
  const {
    loadModel,
    readGlbJson,
    NEUTRAL_PIXEL,
    NEUTRAL_PIXEL_MIME,
    dataUriToBytes,
    dataUriMime,
    createBlobRegistry,
    createTextureStubManager,
    neutralPixelUrl,
    blobUrlForDataUri
  } = await import('../src/loaders.ts')
  const { plyFaceCount } = await import('../../src/format.ts')

  // ------------------------------------------------------------ fixtures

  const POSITIONS = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0])
  const INDICES = new Uint16Array([0, 1, 2])

  function textBytes(text) {
    return new TextEncoder().encode(text).slice().buffer
  }

  function pad4(buffer, fill) {
    return Buffer.concat([buffer, Buffer.alloc((4 - (buffer.length % 4)) % 4, fill)])
  }

  function binaryStl() {
    const buffer = new ArrayBuffer(84 + 50)
    const view = new DataView(buffer)
    view.setUint32(80, 1, true) // one triangle, after the 80-byte header
    const triangle = 84
    const floats = [
      0, 0, 1, // normal
      0, 0, 0, // v1
      1, 0, 0, // v2
      0, 1, 0 // v3
    ]
    floats.forEach((value, index) => view.setFloat32(triangle + index * 4, value, true))
    return buffer
  }

  const ASCII_STL = [
    'solid triangle',
    '  facet normal 0 0 1',
    '    outer loop',
    '      vertex 0 0 0',
    '      vertex 1 0 0',
    '      vertex 0 1 0',
    '    endloop',
    '  endfacet',
    'endsolid triangle',
    ''
  ].join('\n')

  const ASCII_OBJ = ['o tri', 'v 0 0 0', 'v 1 0 0', 'v 0 1 0', 'vn 0 0 1', 'f 1 2 3', ''].join('\n')

  function ply(withFace) {
    const header = [
      'ply',
      'format ascii 1.0',
      'element vertex 3',
      'property float x',
      'property float y',
      'property float z',
      ...(withFace ? ['element face 1', 'property list uchar int vertex_indices'] : []),
      'end_header'
    ]
    const body = ['0 0 0', '1 0 0', '0 1 0', ...(withFace ? ['3 0 1 2'] : [])]
    return `${header.concat(body).join('\n')}\n`
  }

  /**
   * A face-bearing PLY with per-face texture coordinates. three's PLYLoader calls
   * `toNonIndexed()` for these, so `geometry.index` is null even though the file has a face.
   */
  function plyNonIndexedFaces() {
    return [
      'ply',
      'format ascii 1.0',
      'element vertex 3',
      'property float x',
      'property float y',
      'property float z',
      'element face 1',
      'property list uchar int vertex_indices',
      'property list uchar float texcoord',
      'end_header',
      '0 0 0',
      '1 0 0',
      '0 1 0',
      '3 0 1 2 6 0 0 1 0 0 1',
      ''
    ].join('\n')
  }

  /** A pure point cloud: the header declares zero faces. */
  function plyPointCloud() {
    return [
      'ply',
      'format ascii 1.0',
      'element vertex 3',
      'property float x',
      'property float y',
      'property float z',
      'element face 0',
      'property list uchar int vertex_indices',
      'end_header',
      '0 0 0',
      '1 0 0',
      '0 1 0',
      ''
    ].join('\n')
  }

  /** Wraps a glTF JSON object and a binary buffer into a GLB (the buffer becomes the BIN chunk). */
  function buildGlb(json, bin) {
    const document = { ...json, asset: json.asset ?? { version: '2.0' } }
    if (bin) {
      document.buffers = document.buffers ?? [{ byteLength: bin.length }]
    }
    const jsonBytes = Buffer.from(JSON.stringify(document), 'utf8')
    const jsonPadded = pad4(jsonBytes, 0x20)
    const binPadded = bin ? pad4(bin, 0) : null
    const total = 12 + 8 + jsonPadded.length + (binPadded ? 8 + binPadded.length : 0)
    const out = Buffer.alloc(total)
    out.writeUInt32LE(0x46546c67, 0) // 'glTF'
    out.writeUInt32LE(2, 4)
    out.writeUInt32LE(total, 8)
    out.writeUInt32LE(jsonPadded.length, 12)
    out.writeUInt32LE(0x4e4f534a, 16) // 'JSON'
    jsonPadded.copy(out, 20)
    if (binPadded) {
      const offset = 20 + jsonPadded.length
      out.writeUInt32LE(binPadded.length, offset)
      out.writeUInt32LE(0x004e4942, offset + 4) // 'BIN\0'
      binPadded.copy(out, offset + 8)
    }
    return out.buffer.slice(out.byteOffset, out.byteOffset + out.byteLength)
  }

  function triangleBin() {
    return Buffer.concat([Buffer.from(POSITIONS.buffer), Buffer.from(INDICES.buffer)])
  }

  /** A minimal but valid binary glTF: one triangle, one mesh, one node. */
  function minimalGlb() {
    return buildGlb(
      {
        scene: 0,
        scenes: [{ nodes: [0] }],
        nodes: [{ mesh: 0 }],
        meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1, mode: 4 }] }],
        bufferViews: [
          { buffer: 0, byteOffset: 0, byteLength: 36, target: 34962 },
          { buffer: 0, byteOffset: 36, byteLength: 6, target: 34963 }
        ],
        accessors: [
          { bufferView: 0, componentType: 5126, count: 3, type: 'VEC3', min: [0, 0, 0], max: [1, 1, 0] },
          { bufferView: 1, componentType: 5123, count: 3, type: 'SCALAR' }
        ]
      },
      triangleBin()
    )
  }

  /**
   * Two PBR materials (one with `KHR_materials_emissive_strength`), two primitives and one
   * rotation clip, all in one self-contained GLB.
   */
  function richGlb() {
    const positions = Buffer.from(POSITIONS.buffer)
    const indices = Buffer.from(INDICES.buffer)
    const times = Buffer.from(new Float32Array([0, 1]).buffer)
    const quaternions = Buffer.from(new Float32Array([0, 0, 0, 1, 0, 0.7071, 0, 0.7071]).buffer)
    const bin = Buffer.concat([positions, indices, times, quaternions])
    return buildGlb(
      {
        scene: 0,
        scenes: [{ nodes: [0] }],
        nodes: [{ mesh: 0, name: 'rig' }],
        extensionsUsed: ['KHR_materials_emissive_strength'],
        meshes: [
          {
            name: 'pair',
            primitives: [
              { attributes: { POSITION: 0 }, indices: 1, mode: 4, material: 0 },
              { attributes: { POSITION: 0 }, indices: 1, mode: 4, material: 1 }
            ]
          }
        ],
        materials: [
          {
            name: 'emissive',
            pbrMetallicRoughness: {
              baseColorFactor: [0.8, 0.3, 0.2, 1],
              metallicFactor: 0.9,
              roughnessFactor: 0.25
            },
            emissiveFactor: [0.1, 0.2, 0.3],
            extensions: { KHR_materials_emissive_strength: { emissiveStrength: 2.5 } }
          },
          {
            name: 'plain',
            pbrMetallicRoughness: { baseColorFactor: [0.2, 0.7, 0.9, 1] }
          }
        ],
        animations: [
          {
            name: 'spin',
            channels: [{ sampler: 0, target: { node: 0, path: 'rotation' } }],
            samplers: [{ input: 2, output: 3, interpolation: 'LINEAR' }]
          }
        ],
        bufferViews: [
          { buffer: 0, byteOffset: 0, byteLength: 36, target: 34962 },
          { buffer: 0, byteOffset: 36, byteLength: 6, target: 34963 },
          { buffer: 0, byteOffset: 42, byteLength: 8 },
          { buffer: 0, byteOffset: 50, byteLength: 32 }
        ],
        accessors: [
          { bufferView: 0, componentType: 5126, count: 3, type: 'VEC3', min: [0, 0, 0], max: [1, 1, 0] },
          { bufferView: 1, componentType: 5123, count: 3, type: 'SCALAR' },
          { bufferView: 2, componentType: 5126, count: 2, type: 'SCALAR', min: [0], max: [1] },
          { bufferView: 3, componentType: 5126, count: 2, type: 'VEC4' }
        ]
      },
      bin
    )
  }

  /** A .gltf whose buffer lives inside the file as a base64 `data:` URI. */
  function embeddedGltf() {
    const bin = triangleBin()
    const dataUri = `data:application/octet-stream;base64,${bin.toString('base64')}`
    return JSON.stringify({
      asset: { version: '2.0' },
      scene: 0,
      scenes: [{ nodes: [0] }],
      nodes: [{ mesh: 0 }],
      meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1, mode: 4 }] }],
      buffers: [{ byteLength: bin.length, uri: dataUri }],
      bufferViews: [
        { buffer: 0, byteOffset: 0, byteLength: 36, target: 34962 },
        { buffer: 0, byteOffset: 36, byteLength: 6, target: 34963 }
      ],
      accessors: [
        { bufferView: 0, componentType: 5126, count: 3, type: 'VEC3', min: [0, 0, 0], max: [1, 1, 0] },
        { bufferView: 1, componentType: 5123, count: 3, type: 'SCALAR' }
      ]
    })
  }

  /** A .gltf with one rotating node, so the animation path is covered too. */
  function animatedGltf() {
    const times = Buffer.from(new Float32Array([0, 1]).buffer)
    const quaternions = Buffer.from(new Float32Array([0, 0, 0, 1, 0, 0.7071, 0, 0.7071]).buffer)
    const bin = Buffer.concat([Buffer.from(POSITIONS.buffer), Buffer.from(INDICES.buffer), times, quaternions])
    const json = {
      asset: { version: '2.0' },
      scene: 0,
      scenes: [{ nodes: [0] }],
      nodes: [{ mesh: 0, name: 'spin' }],
      meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1, mode: 4 }] }],
      animations: [
        {
          name: 'spin',
          channels: [{ sampler: 0, target: { node: 0, path: 'rotation' } }],
          samplers: [{ input: 2, output: 3, interpolation: 'LINEAR' }]
        }
      ],
      buffers: [{ byteLength: bin.length, uri: 'data:application/octet-stream;base64,' + bin.toString('base64') }],
      bufferViews: [
        { buffer: 0, byteOffset: 0, byteLength: 36 },
        { buffer: 0, byteOffset: 36, byteLength: 6 },
        { buffer: 0, byteOffset: 42, byteLength: 8 },
        { buffer: 0, byteOffset: 50, byteLength: 32 }
      ],
      accessors: [
        { bufferView: 0, componentType: 5126, count: 3, type: 'VEC3', min: [0, 0, 0], max: [1, 1, 0] },
        { bufferView: 1, componentType: 5123, count: 3, type: 'SCALAR' },
        { bufferView: 2, componentType: 5126, count: 2, type: 'SCALAR', min: [0], max: [1] },
        { bufferView: 3, componentType: 5126, count: 2, type: 'VEC4' }
      ]
    }
    return JSON.stringify(json)
  }

  /**
   * A .gltf that names a texture in a sibling file. `useTexture` decides whether a material
   * actually references it: when it does, the loader resolves it through the LoadingManager
   * (which swaps in the neutral pixel); when it does not, only the inspection warning fires.
   */
  function externalImageGltf(useTexture) {
    const bin = triangleBin()
    const json = {
      asset: { version: '2.0' },
      scene: 0,
      scenes: [{ nodes: [0] }],
      nodes: [{ mesh: 0 }],
      meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1, mode: 4, material: 0 }] }],
      materials: useTexture
        ? [{ pbrMetallicRoughness: { baseColorTexture: { index: 0 } } }]
        : [{ pbrMetallicRoughness: { baseColorFactor: [1, 1, 1, 1] } }],
      images: [{ uri: 'textures/albedo.png' }],
      textures: [{ source: 0 }],
      buffers: [{ byteLength: bin.length, uri: 'data:application/octet-stream;base64,' + bin.toString('base64') }],
      bufferViews: [
        { buffer: 0, byteOffset: 0, byteLength: 36, target: 34962 },
        { buffer: 0, byteOffset: 36, byteLength: 6, target: 34963 }
      ],
      accessors: [
        { bufferView: 0, componentType: 5126, count: 3, type: 'VEC3', min: [0, 0, 0], max: [1, 1, 0] },
        { bufferView: 1, componentType: 5123, count: 3, type: 'SCALAR' }
      ]
    }
    return JSON.stringify(json)
  }

  function worldBox(model) {
    const box = new THREE.Box3().setFromObject(model.root)
    return { box, size: box.getSize(new THREE.Vector3()) }
  }

  function expectFiniteBox(model, label) {
    const { box, size } = worldBox(model)
    for (const value of [...box.min.toArray(), ...box.max.toArray(), ...size.toArray()]) {
      assert.ok(Number.isFinite(value), `${label}: bounding box has a non-finite value`)
    }
  }

  // ------------------------------------------------------------ PNG validation helpers

  const CRC_TABLE = (() => {
    const table = new Uint32Array(256)
    for (let n = 0; n < 256; n += 1) {
      let c = n
      for (let k = 0; k < 8; k += 1) {
        c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
      }
      table[n] = c >>> 0
    }
    return table
  })()

  function crc32(bytes) {
    let c = 0xffffffff
    for (const byte of bytes) {
      c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8)
    }
    return (c ^ 0xffffffff) >>> 0
  }

  /** Walks the PNG, verifying every chunk's CRC32, and returns the inflated IDAT stream. */
  function readPng(bytes) {
    const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
    assert.deepEqual([...bytes.subarray(0, 8)], signature, 'PNG signature')
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    const chunks = []
    const idat = []
    let offset = 8
    while (offset + 12 <= bytes.length) {
      const length = view.getUint32(offset)
      const type = Buffer.from(bytes.subarray(offset + 4, offset + 8)).toString('ascii')
      const data = bytes.subarray(offset + 8, offset + 8 + length)
      const stored = view.getUint32(offset + 8 + length)
      const computed = crc32(Buffer.concat([Buffer.from(type, 'ascii'), data]))
      assert.equal(stored, computed, `CRC32 for the ${type} chunk`)
      chunks.push(type)
      if (type === 'IDAT') {
        idat.push(Buffer.from(data))
      }
      offset += 12 + length
      if (type === 'IEND') {
        break
      }
    }
    assert.deepEqual(chunks.slice(0, 1), ['IHDR'])
    assert.equal(chunks[chunks.length - 1], 'IEND')
    assert.equal(offset, bytes.length, 'no trailing bytes after IEND')
    return { chunks, pixels: inflateSync(Buffer.concat(idat)) }
  }

  // ------------------------------------------------------------ tests

  test('parses a binary STL with one triangle and sits it on the grid', async () => {
    const model = await loadModel(binaryStl(), 'stl')
    assert.equal(model.stats.meshes, 1)
    assert.equal(model.stats.triangles, 1)
    assert.equal(model.stats.vertices, 3)
    expectFiniteBox(model, 'binary stl')
    const { box, size } = worldBox(model)
    assert.ok(Math.abs(box.min.y) < 1e-6, 'the model bottom should rest on y = 0')
    assert.ok(Math.abs(size.x - 1) < 1e-6)
    assert.ok(Math.abs(size.y - 1) < 1e-6)
  })

  test('parses an ASCII STL', async () => {
    const model = await loadModel(textBytes(ASCII_STL), 'stl')
    assert.equal(model.stats.meshes, 1)
    assert.equal(model.stats.triangles, 1)
    expectFiniteBox(model, 'ascii stl')
  })

  test('parses an ASCII OBJ and gives it a PBR material', async () => {
    const model = await loadModel(textBytes(ASCII_OBJ), 'obj')
    assert.equal(model.stats.meshes, 1)
    assert.equal(model.stats.triangles, 1)
    let standard = 0
    model.root.traverse((node) => {
      if (node.isMesh) {
        const materials = Array.isArray(node.material) ? node.material : [node.material]
        standard += materials.filter((material) => material.isMeshStandardMaterial).length
      }
    })
    assert.ok(standard >= 1, 'OBJ meshes should use MeshStandardMaterial')
    expectFiniteBox(model, 'obj')
  })

  test('parses an indexed face-bearing PLY as a mesh and a point-cloud PLY as points', async () => {
    const mesh = await loadModel(textBytes(ply(true)), 'ply')
    assert.equal(mesh.stats.meshes, 1)
    assert.equal(mesh.stats.triangles, 1)
    assert.equal(plyFaceCount(textBytes(ply(true))), 1)
    expectFiniteBox(mesh, 'ply mesh')

    const points = await loadModel(textBytes(ply(false)), 'ply')
    assert.equal(points.stats.meshes, 0)
    assert.equal(points.stats.points, 3)
    let pointObjects = 0
    points.root.traverse((node) => {
      if (node.isPoints) {
        pointObjects += 1
      }
    })
    assert.equal(pointObjects, 1)
    expectFiniteBox(points, 'ply points')
  })

  test('a face-bearing but non-indexed PLY is still a mesh', async () => {
    const bytes = textBytes(plyNonIndexedFaces())
    assert.equal(plyFaceCount(bytes), 1)
    const model = await loadModel(bytes, 'ply')
    assert.equal(model.stats.meshes, 1, 'a PLY with faces must render as a mesh')
    assert.equal(model.stats.triangles, 1)
    let indexlessMeshes = 0
    model.root.traverse((node) => {
      if (node.isMesh) {
        if (node.geometry.index === null) {
          indexlessMeshes += 1
        }
      }
    })
    assert.equal(indexlessMeshes, 1, 'the fixture must exercise non-indexed geometry')
    expectFiniteBox(model, 'ply non-indexed')
  })

  test('a PLY that declares `element face 0` stays a point cloud', async () => {
    const bytes = textBytes(plyPointCloud())
    assert.equal(plyFaceCount(bytes), 0)
    const model = await loadModel(bytes, 'ply')
    assert.equal(model.stats.meshes, 0)
    assert.equal(model.stats.points, 3)
  })

  test('plyFaceCount reads the header, tolerates CRLF and reports null when absent', () => {
    assert.equal(plyFaceCount(textBytes('ply\r\nformat ascii 1.0\r\nelement face 12\r\nend_header\r\n')), 12)
    assert.equal(plyFaceCount(textBytes('ply\nformat ascii 1.0\nelement vertex 3\nend_header\n')), null)
    assert.equal(plyFaceCount(new ArrayBuffer(0)), null)
    assert.equal(plyFaceCount(textBytes('not a ply')), null)
  })

  test('plyFaceCount scans a header larger than 64 KiB', () => {
    const comments = Array.from(
      { length: 3000 },
      (_, index) => `comment padding ${index} ${'x'.repeat(20)}`
    )
    const header = ['ply', 'format ascii 1.0', ...comments, 'element vertex 3', 'element face 1', 'end_header']
    const text = [...header, '0 0 0', '1 0 0', '0 1 0', '3 0 1 2', ''].join('\n')
    assert.ok(text.length > 70 * 1024, 'the fixture header must be larger than 64 KiB')
    assert.equal(plyFaceCount(textBytes(text)), 1)
    // The marker inside a comment line must not end the header early.
    assert.equal(
      plyFaceCount(
        textBytes(['ply\n', 'comment mentions end_header in passing\n', 'element face 2\n', 'end_header\n'].join(''))
      ),
      2
    )
  })

  test('parses a minimal binary GLB', async () => {
    const glb = minimalGlb()
    const chunk = readGlbJson(glb)
    assert.ok(chunk && chunk.includes('"asset"'), 'the JSON chunk should be readable')

    const model = await loadModel(glb, 'glb')
    assert.equal(model.stats.meshes, 1)
    assert.equal(model.stats.triangles, 1)
    assert.equal(model.stats.vertices, 3)
    assert.equal(model.animations.length, 0)
    expectFiniteBox(model, 'glb')
  })

  test('parses a multi-material, emissive-strength, animated GLB', async () => {
    const model = await loadModel(richGlb(), 'glb')
    assert.equal(model.stats.meshes, 2, 'two primitives should produce two meshes')
    assert.equal(model.stats.triangles, 2)
    assert.ok(model.stats.materials >= 2, 'both PBR materials should survive')
    assert.equal(model.stats.textures, 0)
    assert.equal(model.animations.length, 1)
    assert.equal(model.animations[0].name, 'spin')

    const materials = new Set()
    model.root.traverse((node) => {
      if (!node.isMesh) {
        return
      }
      for (const material of Array.isArray(node.material) ? node.material : [node.material]) {
        materials.add(material)
      }
    })
    const emissive = [...materials].find((material) => material.name === 'emissive')
    assert.ok(emissive, 'the emissive material should be present')
    assert.equal(emissive.emissiveIntensity, 2.5, 'KHR_materials_emissive_strength must survive')
    assert.ok(emissive.isMeshStandardMaterial)
    expectFiniteBox(model, 'rich glb')
  })

  test('parses a .gltf with an embedded buffer URI and frees its blob URLs', async () => {
    const model = await loadModel(textBytes(embeddedGltf()), 'gltf')
    assert.equal(model.stats.meshes, 1)
    assert.equal(model.stats.triangles, 1)
    assert.ok(model.blobUrls.length >= 1, 'embedded data URIs become blob URLs')
    assert.ok(model.blobUrls.every((url) => url.startsWith('blob:')))
    expectFiniteBox(model, 'gltf')
    for (const url of model.blobUrls) {
      URL.revokeObjectURL(url)
    }
  })

  test('parses an animated glTF and keeps its clip', async () => {
    const model = await loadModel(textBytes(animatedGltf()), 'gltf')
    assert.equal(model.stats.meshes, 1)
    assert.equal(model.animations.length, 1)
    assert.equal(model.animations[0].name, 'spin')
    assert.equal(model.animations[0].duration, 1)
    assert.ok(model.animations[0].tracks.length >= 1)
    for (const url of model.blobUrls) {
      URL.revokeObjectURL(url)
    }
  })

  test('reports external buffers instead of silently rendering nothing', async () => {
    const gltf = JSON.stringify({
      asset: { version: '2.0' },
      buffers: [{ uri: 'scene.bin', byteLength: 12 }]
    })
    await assert.rejects(() => loadModel(textBytes(gltf), 'gltf'), /error\.externalBuffers/)
  })

  test('an external image in .gltf is reported and stubbed with a tracked blob URL', async () => {
    // Node has no image decoder, so three logs the texture it could not decode. Capture that
    // noise; the replacement is what this test checks (the buffer blob + the neutral pixel blob).
    const originalError = console.error
    console.error = () => {}
    let model
    try {
      model = await loadModel(textBytes(externalImageGltf(true)), 'gltf')
    } finally {
      console.error = originalError
    }
    assert.equal(model.externalTextureCount, 1)
    assert.ok(model.warnings.includes('warning.externalTextures'))
    assert.equal(model.stats.meshes, 1)
    assert.equal(model.blobUrls.length, 2, 'one buffer blob plus one neutral-pixel blob')
    for (const url of model.blobUrls) {
      assert.ok(url.startsWith('blob:'), `expected a blob URL, got ${url}`)
      assert.ok(!url.startsWith('data:'), 'no data: URL may survive the loader')
    }
    for (const url of model.blobUrls) {
      URL.revokeObjectURL(url)
    }
  })

  test('an unused external image still warns about missing textures', async () => {
    const model = await loadModel(textBytes(externalImageGltf(false)), 'gltf')
    assert.equal(model.externalTextureCount, 1)
    assert.ok(model.warnings.includes('warning.externalTextures'))
    for (const url of model.blobUrls) {
      URL.revokeObjectURL(url)
    }
  })

  test('the texture stub manager rewrites data: and external URLs to tracked blobs', () => {
    const registry = createBlobRegistry()
    const stubs = { count: 0, declared: 0, urls: new Set() }
    const manager = createTextureStubManager(stubs, registry)

    const dataUri = 'data:image/png;base64,AAEC'
    const fromData = manager.resolveURL(dataUri)
    assert.match(fromData, /^blob:/)
    assert.equal(manager.resolveURL(dataUri), fromData, 'duplicate data URIs share one blob URL')
    assert.equal(registry.urls.filter((url) => url === fromData).length, 1)

    const first = manager.resolveURL('textures/a.png')
    const second = manager.resolveURL('textures/b.png')
    assert.match(first, /^blob:/)
    assert.equal(first, second, 'every replaced texture uses the one neutral pixel blob')
    assert.equal(first, neutralPixelUrl(registry))
    assert.equal(stubs.count, 2, 'both external textures are counted')
    assert.ok(registry.urls.includes(first))

    assert.equal(blobUrlForDataUri(dataUri, registry), fromData, 'the registry memoises by URI')

    for (const url of registry.urls) {
      URL.revokeObjectURL(url)
    }
  })

  test('the neutral pixel is a valid 1x1 grey PNG (#808080FF)', () => {
    assert.equal(dataUriMime(NEUTRAL_PIXEL), NEUTRAL_PIXEL_MIME)
    assert.equal(dataUriMime(NEUTRAL_PIXEL), 'image/png')
    const bytes = dataUriToBytes(NEUTRAL_PIXEL)
    const { chunks, pixels } = readPng(bytes)
    assert.ok(chunks.includes('IDAT'))
    // 1x1 RGBA, 8-bit: one filter byte followed by R, G, B, A.
    assert.deepEqual([...pixels], [0x00, 0x80, 0x80, 0x80, 0xff])
  })

  test('data: URI decoding preserves bytes and never goes through UTF-8', () => {
    // The old `decodeURIComponent` path either threw or replaced these lone bytes.
    assert.deepEqual([...dataUriToBytes('data:application/octet-stream,%00%FF')], [0x00, 0xff])
    assert.deepEqual(
      [...dataUriToBytes('data:application/octet-stream;base64,AP8=')],
      [0x00, 0xff],
      'base64 and percent-encoded payloads decode identically'
    )
    assert.deepEqual([...dataUriToBytes('data:text/plain,hello')], [...new TextEncoder().encode('hello')])
    // A literal multi-byte character is UTF-8 encoded, while %XX bytes stay raw.
    assert.deepEqual([...dataUriToBytes('data:text/plain,%C3%A9')], [0xc3, 0xa9])
    assert.deepEqual([...dataUriToBytes('data:text/plain,é')], [0xc3, 0xa9])
    // A base64 payload may legally be percent-escaped; `atob('AP8%3D')` alone would throw.
    assert.deepEqual(
      [...dataUriToBytes('data:application/octet-stream;base64,AP8%3D')],
      [0x00, 0xff],
      'a %3D-escaped base64 payload decodes like the plain `AP8=` one'
    )
    // `%2B`, `%2F` and ASCII whitespace are legal inside a base64 payload too.
    assert.deepEqual(
      [...dataUriToBytes('data:application/octet-stream;base64,%2F%2B8%3D%0A')],
      [...dataUriToBytes('data:application/octet-stream;base64,/+8=')],
      'percent-escaped base64 with whitespace matches the raw payload'
    )
  })
}

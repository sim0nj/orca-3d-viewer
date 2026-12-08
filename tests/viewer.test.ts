import { assert, mockEditorHost, test } from 'orca/testing'
import {
  computeCameraFit,
  isFiniteFit,
  CAMERA_PRESETS,
  MIN_RADIUS,
  type BoundingBoxLike,
  type CameraFit,
  type CameraPreset,
  type Vec3
} from '../src/camera-math.ts'
import { FrameScheduler, type FrameHost } from '../src/render-scheduler.ts'
import {
  createDocumentBridge,
  toModelDocument,
  type ModelDocument,
  type DocumentContent
} from '../src/document-bridge.ts'
import {
  detectModelFormat,
  formatByteSize,
  formatCount,
  inspectGltfJson,
  normalizeFileType,
  plyFaceCount
} from '../src/format.ts'
import { createTranslator, messages, resolveLocale, type MessageKey } from '../src/i18n.ts'

function bytesOf(text: string): ArrayBuffer {
  return new TextEncoder().encode(text).slice().buffer as ArrayBuffer
}

function glbBytes(): ArrayBuffer {
  const buffer = new ArrayBuffer(12)
  const view = new DataView(buffer)
  view.setUint32(0, 0x46546c67, true) // 'glTF'
  view.setUint32(4, 2, true)
  view.setUint32(8, 12, true)
  return buffer
}

function binaryStlBytes(triangles: number): ArrayBuffer {
  const buffer = new ArrayBuffer(84 + triangles * 50)
  new DataView(buffer).setUint32(80, triangles, true)
  return buffer
}

function asciiStlBytes(): ArrayBuffer {
  return bytesOf(
    [
      'solid cube',
      '  facet normal 0 0 1',
      '    outer loop',
      '      vertex 0 0 0',
      '      vertex 1 0 0',
      '      vertex 0 1 0',
      '    endloop',
      '  endfacet',
      'endsolid cube',
      ''
    ].join('\n')
  )
}

function objBytes(): ArrayBuffer {
  return bytesOf(['o triangle', 'v 0 0 0', 'v 1 0 0', 'v 0 1 0', 'f 1 2 3', ''].join('\n'))
}

function plyBytes(): ArrayBuffer {
  return bytesOf(
    ['ply', 'format ascii 1.0', 'element vertex 3', 'property float x', 'end_header', '0 0 0', '1 0 0', '0 1 0', ''].join(
      '\n'
    )
  )
}

function fbxBytes(): ArrayBuffer {
  return bytesOf('Kaydara FBX Binary  \u0000\u001a\u0000')
}

function threeMfBytes(): ArrayBuffer {
  const buffer = new ArrayBuffer(32)
  const view = new Uint8Array(buffer)
  view.set([0x50, 0x4b, 0x03, 0x04], 0) // PK\x03\x04
  return buffer
}

function colladaBytes(): ArrayBuffer {
  return bytesOf('<?xml version="1.0"?>\n<COLLADA xmlns="http://www.collada.org/2005/11/COLLADASchema"></COLLADA>')
}

function gltfBytes(): ArrayBuffer {
  return bytesOf('{"asset":{"version":"2.0"},"scenes":[{"nodes":[]}]}')
}

// ---------------------------------------------------------------- format detection

test('normalizeFileType accepts suffixes with and without a dot, in any case', () => {
  assert.equal(normalizeFileType('glb'), 'glb')
  assert.equal(normalizeFileType('.GLB'), 'glb')
  assert.equal(normalizeFileType('  .Obj '), 'obj')
  assert.equal(normalizeFileType('3MF'), '3mf')
  assert.equal(normalizeFileType('dae'), 'dae')
  assert.equal(normalizeFileType('step'), null)
  assert.equal(normalizeFileType(''), null)
  assert.equal(normalizeFileType(undefined), null)
})

test('detectModelFormat trusts the declared suffix first, dot or not', () => {
  for (const format of ['glb', 'gltf', 'obj', 'stl', 'ply', 'fbx', 'dae', '3mf'] as const) {
    assert.equal(detectModelFormat(new ArrayBuffer(0), format), format)
    assert.equal(detectModelFormat(new ArrayBuffer(0), `.${format}`), format)
    assert.equal(detectModelFormat(new ArrayBuffer(0), format.toUpperCase()), format)
  }
  // A misleading suffix wins over the magic bytes, as Orca itself decided by suffix.
  assert.equal(detectModelFormat(glbBytes(), 'obj'), 'obj')
})

test('detectModelFormat sniffs every supported format from its bytes', () => {
  assert.equal(detectModelFormat(glbBytes()), 'glb')
  assert.equal(detectModelFormat(threeMfBytes()), '3mf')
  assert.equal(detectModelFormat(fbxBytes()), 'fbx')
  assert.equal(detectModelFormat(plyBytes()), 'ply')
  assert.equal(detectModelFormat(binaryStlBytes(1)), 'stl')
  assert.equal(detectModelFormat(asciiStlBytes()), 'stl')
  assert.equal(detectModelFormat(gltfBytes()), 'gltf')
  assert.equal(detectModelFormat(colladaBytes()), 'dae')
  assert.equal(detectModelFormat(objBytes()), 'obj')
})

test('detectModelFormat returns null for empty and unknown files', () => {
  assert.equal(detectModelFormat(new ArrayBuffer(0)), null)
  assert.equal(detectModelFormat(bytesOf('hello world, not a model')), null)
  assert.equal(detectModelFormat(bytesOf('v 0 0 0\nv 1 0 0\n')), null) // vertices without faces
  assert.equal(detectModelFormat(new ArrayBuffer(84)), null) // STL header without a count
})

// ---------------------------------------------------------------- glTF inspection

test('inspectGltfJson accepts embedded data URIs', () => {
  const result = inspectGltfJson(
    JSON.stringify({
      asset: { version: '2.0' },
      buffers: [{ uri: 'data:application/octet-stream;base64,AAAA', byteLength: 3 }],
      images: [{ uri: 'data:image/png;base64,AAAA' }]
    })
  )
  assert.equal(result.valid, true)
  assert.equal(result.hasExternalBuffers, false)
  assert.deepEqual(result.externalBufferUris, [])
  assert.equal(result.hasExternalImages, false)
  assert.deepEqual(result.externalImageUris, [])
  assert.deepEqual(result.extensionsRequired, [])
})

test('inspectGltfJson reports external buffers and images', () => {
  const buffers = inspectGltfJson(
    JSON.stringify({
      asset: { version: '2.0' },
      buffers: [{ uri: 'scene.bin', byteLength: 16 }]
    })
  )
  assert.equal(buffers.valid, true)
  assert.equal(buffers.hasExternalBuffers, true)
  assert.deepEqual(buffers.externalBufferUris, ['scene.bin'])

  const images = inspectGltfJson(
    JSON.stringify({
      asset: { version: '2.0' },
      images: [{ uri: 'textures/albedo.png' }, { uri: 'data:image/png;base64,AAAA' }]
    })
  )
  assert.equal(images.valid, true)
  assert.equal(images.hasExternalImages, true)
  assert.deepEqual(images.externalImageUris, ['textures/albedo.png'])
})

test('inspectGltfJson rejects broken JSON and reports required extensions', () => {
  const broken = inspectGltfJson('{ not json')
  assert.equal(broken.valid, false)
  assert.ok(broken.error)
  assert.equal(inspectGltfJson('{"scenes":[]}').valid, false)

  const draco = inspectGltfJson(
    JSON.stringify({
      asset: { version: '2.0' },
      extensionsRequired: ['KHR_draco_mesh_compression', 'KHR_materials_unlit'],
      extensionsUsed: ['KHR_draco_mesh_compression']
    })
  )
  assert.equal(draco.valid, true)
  assert.deepEqual(draco.extensionsRequired, ['KHR_draco_mesh_compression', 'KHR_materials_unlit'])
})

test('plyFaceCount reads element face from the header only', () => {
  const header = (faceLine: string): ArrayBuffer =>
    bytesOf(
      ['ply', 'format ascii 1.0', 'element vertex 3', faceLine, 'end_header', '0 0 0', '1 0 0', '0 1 0', ''].join(
        '\n'
      )
    )
  assert.equal(plyFaceCount(header('element face 4')), 4)
  assert.equal(plyFaceCount(header('element face 0')), 0)
  assert.equal(plyFaceCount(bytesOf('ply\nformat ascii 1.0\nelement vertex 3\nend_header\n')), null)
  assert.equal(plyFaceCount(new ArrayBuffer(0)), null)
  assert.equal(plyFaceCount(bytesOf('definitely not a ply file')), null)
  // Anything after end_header is body, not a header line.
  assert.equal(
    plyFaceCount(bytesOf(['ply', 'format ascii 1.0', 'element vertex 3', 'end_header', 'element face 9', ''].join('\n'))),
    null
  )
})

test('plyFaceCount reads element face past the first 64 KiB of header comments', () => {
  const comments = Array.from(
    { length: 2400 },
    (_, index) => `comment padding ${index} ${'y'.repeat(24)}`
  )
  const header = ['ply', 'format ascii 1.0', ...comments, 'element vertex 3', 'element face 1', 'end_header']
  const text = [...header, '0 0 0', '1 0 0', '0 1 0', '3 0 1 2', ''].join('\n')
  assert.ok(text.length > 70 * 1024, 'the fixture header must be larger than 64 KiB')
  assert.equal(plyFaceCount(bytesOf(text)), 1)

  // A comment that merely mentions the marker must not end the header early.
  assert.equal(
    plyFaceCount(bytesOf(['ply', 'comment see end_header below', 'element face 7', 'end_header', ''].join('\n'))),
    7
  )
})

test('formatByteSize and formatCount stay readable', () => {
  assert.equal(formatByteSize(0), '0 B')
  assert.equal(formatByteSize(512), '512 B')
  assert.equal(formatByteSize(1024), '1.0 KB')
  assert.equal(formatByteSize(1536), '1.5 KB')
  assert.equal(formatByteSize(1024 * 1024), '1.0 MB')
  assert.equal(formatCount(0), '0')
  assert.equal(formatCount(999), '999')
  assert.equal(formatCount(12345), '12,345')
  assert.equal(formatCount(1234567), '1,234,567')
})

// ---------------------------------------------------------------- camera math

const CUBE: BoundingBoxLike = { min: [-1, -2, -3], max: [1, 2, 3] }

function assertFinite(fit: CameraFit, label: string): void {
  assert.equal(isFiniteFit(fit), true, `${label} produced a non-finite value`)
  assert.ok(fit.near > 0, `${label} near must be positive`)
  assert.ok(fit.far > fit.near, `${label} far must be beyond near`)
  assert.ok(fit.distance > 0, `${label} distance must be positive`)
  assert.ok(fit.radius > 0, `${label} radius must be positive`)
}

function distanceTo(fit: CameraFit): number {
  return Math.hypot(
    fit.position[0] - fit.target[0],
    fit.position[1] - fit.target[1],
    fit.position[2] - fit.target[2]
  )
}

test('computeCameraFit frames a normal box from every preset, in both projections', () => {
  for (const preset of CAMERA_PRESETS) {
    for (const projection of ['perspective', 'orthographic'] as const) {
      const fit = computeCameraFit(CUBE, preset, { projection, aspect: 16 / 9 })
      assertFinite(fit, `${preset}/${projection}`)
      assert.equal(fit.projection, projection)
      assert.equal(fit.preset, preset)
      assert.deepEqual(fit.target, [0, 0, 0])
      // The camera sits `distance` away from the target, along the preset's direction.
      assert.ok(Math.abs(distanceTo(fit) - fit.distance) < 1e-9)
      assert.ok(fit.distance > fit.radius)
      if (projection === 'orthographic') {
        assert.ok(fit.width > 0 && fit.height > 0)
        assert.ok(Math.abs(fit.width / fit.height - 16 / 9) < 1e-9)
      }
    }
  }
})

test('computeCameraFit points each preset the right way', () => {
  const at = (preset: CameraPreset): CameraFit => computeCameraFit(CUBE, preset, { aspect: 1 })
  assert.ok(at('front').position[2] > 0)
  assert.ok(at('back').position[2] < 0)
  assert.ok(at('left').position[0] < 0)
  assert.ok(at('right').position[0] > 0)
  assert.ok(at('top').position[1] > 0)
  assert.ok(at('bottom').position[1] < 0)
  // Up stays on Y for OrbitControls, with only a hair of Z so the vertical views are not
  // collinear (which would make lookAt degenerate).
  assert.ok(at('top').up[1] > 0)
  assert.ok(at('bottom').up[1] < 0)
  assert.ok(Math.abs(at('top').up[2]) > 0 && Math.abs(at('top').up[2]) < 1e-2)
  assert.ok(Math.abs(at('bottom').up[2]) > 0 && Math.abs(at('bottom').up[2]) < 1e-2)
  assert.deepEqual(at('front').up, [0, 1, 0])
  assert.deepEqual(at('iso').up, [0, 1, 0])
  const iso = at('iso')
  assert.ok(iso.position[0] > 0 && iso.position[1] > 0 && iso.position[2] > 0)
})

test('computeCameraFit survives a degenerate, point-only box', () => {
  const point = { min: [5, 5, 5] as [number, number, number], max: [5, 5, 5] as [number, number, number] }
  for (const projection of ['perspective', 'orthographic'] as const) {
    const fit = computeCameraFit(point, 'iso', { projection, aspect: 1 })
    assertFinite(fit, `point/${projection}`)
    assert.equal(fit.target[0], 5)
    assert.equal(fit.target[1], 5)
    assert.equal(fit.target[2], 5)
    assert.equal(fit.radius, MIN_RADIUS)
    assert.ok(Number.isFinite(fit.position[0]) && Number.isFinite(fit.position[1]))
    assert.ok(Number.isFinite(fit.position[2]))
  }
  // A flat plane (zero height) must not produce NaN either.
  const flat = { min: [-2, 0, -2] as [number, number, number], max: [2, 0, 2] as [number, number, number] }
  assertFinite(computeCameraFit(flat, 'top', { projection: 'orthographic' }), 'flat/top')
})

// ---------------------------------------------------------------- node focus

test('focusing a tiny node keeps its near plane in front of the box', () => {
  // A 0.002-radius node inside a radius-1 model: the model-wide near plane (0.01) would clip it.
  const tiny: BoundingBoxLike = { min: [-0.001, -0.001, -0.001], max: [0.001, 0.001, 0.001] }
  const directions: Vec3[] = [
    [0, 0, 1],
    [0.6, 0.5, 0.6],
    [0, 1, 0.0001],
    [0.2, -0.9, 0.2]
  ]
  for (const direction of directions) {
    for (const projection of ['perspective', 'orthographic'] as const) {
      const fit = computeCameraFit(tiny, 'iso', { projection, aspect: 16 / 9, fovDeg: 45, direction })
      assertFinite(fit, `tiny/${projection}/${direction.join(',')}`)
      assert.equal(fit.radius > 0.001, true)
      assert.ok(
        fit.near < fit.distance - fit.radius,
        `near ${fit.near} must sit in front of the node (distance ${fit.distance}, radius ${fit.radius})`
      )
      if (projection === 'orthographic') {
        assert.ok(fit.width > 0 && fit.height > 0)
        assert.ok(fit.width / fit.height >= 16 / 9 - 1e-9)
      }
    }
  }
})

test('a custom view direction keeps up stable for any angle', () => {
  const down = computeCameraFit(CUBE, 'iso', { direction: [0, -1, 0] })
  assert.ok(down.up[1] < 0, 'looking up from below must not leave up collinear')
  assert.ok(Math.abs(down.up[2]) > 0)
  const level = computeCameraFit(CUBE, 'iso', { direction: [1, 0, 0] })
  assert.deepEqual(level.up, [0, 1, 0])
})

// ---------------------------------------------------------------- frame scheduler

test('the frame scheduler queues one frame and stops when idle', () => {
  const queued = new Map<number, (time: number) => void>()
  let nextId = 1
  let renders = 0
  let busy = true
  let hidden = false
  const host: FrameHost = {
    requestFrame(callback) {
      const id = nextId
      nextId += 1
      queued.set(id, callback)
      return id
    },
    cancelFrame(id) {
      queued.delete(id)
    },
    isHidden: () => hidden,
    renderFrame() {
      renders += 1
      // OrbitControls fires `'change'` from update(), which asks for a frame mid-tick.
      if (busy) {
        scheduler.request()
      }
      return busy
    }
  }
  const scheduler = new FrameScheduler(host)

  assert.equal(scheduler.queued, 0)
  scheduler.request()
  scheduler.request()
  assert.equal(queued.size, 1, 'duplicate requests collapse into one frame')

  for (let frame = 0; frame < 3; frame += 1) {
    const entry = [...queued.entries()][0]
    assert.ok(entry, 'a frame is queued while the control is moving')
    queued.delete(entry[0])
    entry[1](frame * 16)
    assert.equal(queued.size, 1, 'a request from inside the tick must not double-queue')
  }
  assert.equal(renders, 3)

  busy = false
  const last = [...queued.entries()][0]
  queued.delete(last[0])
  last[1](64)
  assert.equal(queued.size, 0, 'an idle viewer stops scheduling')

  hidden = true
  scheduler.request()
  assert.equal(queued.size, 0, 'a hidden page schedules nothing')

  hidden = false
  scheduler.request()
  assert.equal(queued.size, 1)
  scheduler.cancel()
  assert.equal(queued.size, 0, 'cancel clears the pending handle')
  scheduler.dispose()
})

// ---------------------------------------------------------------- document bridge

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))

test('the document bridge loads once, deduplicates, and never edits', async () => {
  const host = mockEditorHost({ bytes: glbBytes() }, { fileType: 'glb' })
  const seen: ModelDocument[] = []
  const bridge = await createDocumentBridge(host.orca.document!, (document) => seen.push(document))

  assert.equal(seen.length, 1, 'the initial replay and get() must collapse to one load')
  assert.equal(seen[0].format, 'glb')
  assert.equal(seen[0].fileType, 'glb')
  assert.equal(seen[0].isReload, false)
  assert.equal(seen[0].empty, false)
  assert.equal(seen[0].byteLength, glbBytes().byteLength)
  assert.equal(seen[0].readOnly, false)

  // An agent rewrites the file while the tab is open.
  host.replace(new Uint8Array([1, 2, 3]).buffer)
  await tick()
  assert.equal(seen.length, 2)
  assert.equal(seen[1].isReload, true)
  assert.equal(seen[1].byteLength, 3)

  // A second outside change arrives as its own version.
  host.replace(new Uint8Array([4, 5]).buffer)
  await tick()
  assert.equal(seen.length, 3)
  assert.equal(seen[2].isReload, true)

  bridge.dispose()
  host.replace(new Uint8Array([6]).buffer)
  await tick()
  assert.equal(seen.length, 3, 'a disposed bridge must stop listening')
  assert.equal(host.edits.length, 0, 'a viewer must never write to the document')

  host.dispose()
})

test('the document bridge handles empty and text documents', async () => {
  const emptyHost = mockEditorHost({ bytes: new Uint8Array(0) })
  const empty: ModelDocument[] = []
  const emptyBridge = await createDocumentBridge(emptyHost.orca.document!, (document) => empty.push(document))
  assert.equal(empty.length, 1)
  assert.equal(empty[0].empty, true)
  assert.equal(empty[0].byteLength, 0)
  assert.equal(empty[0].format, null)
  emptyBridge.dispose()
  assert.equal(emptyHost.edits.length, 0)
  emptyHost.dispose()

  const textHost = mockEditorHost({ text: '{"asset":{"version":"2.0"}}' }, { fileType: 'gltf' })
  const text: ModelDocument[] = []
  const textBridge = await createDocumentBridge(textHost.orca.document!, (document) => text.push(document))
  assert.equal(text.length, 1)
  assert.equal(text[0].format, 'gltf')
  assert.equal(text[0].empty, false)
  assert.ok(text[0].byteLength > 0)
  textBridge.dispose()
  assert.equal(textHost.edits.length, 0)
  textHost.dispose()
})

test('toModelDocument encodes text content and detects the format from bytes', () => {
  const textContent: DocumentContent = { kind: 'text', text: 'solid part\nfacet normal 0 0 1\nendsolid part' }
  const document = toModelDocument(
    { version: 7, readOnly: true, content: textContent, fileType: 'stl' },
    true
  )
  assert.equal(document.format, 'stl')
  assert.equal(document.isReload, true)
  assert.equal(document.readOnly, true)
  assert.ok(document.byteLength > 0)
  assert.equal(document.empty, false)
})

// ---------------------------------------------------------------- i18n

test('locales resolve from a BCP-47 tag and every English key is translated', () => {
  assert.equal(resolveLocale('zh-CN'), 'zh')
  assert.equal(resolveLocale('zh_Hant'), 'zh')
  assert.equal(resolveLocale('en-US'), 'en')
  assert.equal(resolveLocale(undefined), 'en')
  for (const key of Object.keys(messages.en) as MessageKey[]) {
    assert.ok(messages.zh[key].length > 0, `missing zh translation for ${key}`)
  }
  const t = createTranslator('zh-CN')
  assert.ok(t('error.parse', { format: 'GLB' }).includes('GLB'))
  assert.equal(t('toolbar.wireframe'), '线框')
  assert.equal(createTranslator('en')('toolbar.wireframe'), 'Wireframe')
})

/**
 * The Three.js viewport: renderer, camera, lights, on-demand rendering, and all the display
 * toggles. It renders only when something changed (damping, auto-rotate, animation, a transition,
 * a resize, a theme or a toggle), so an idle viewer costs nothing.
 */

import * as THREE from 'three'
import { OrbitControls } from 'three/addons/controls/OrbitControls.js'
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js'
import {
  boxMetrics,
  computeCameraFit,
  isFiniteFit,
  type BoundingBoxLike,
  type CameraFit,
  type CameraPreset,
  type CameraProjection,
  type Vec3
} from '../../src/camera-math.ts'
import { FrameScheduler } from '../../src/render-scheduler.ts'
import { disposeObject, revokeBlobUrls, type LoadedModel, type SceneNodeInfo } from './loaders.ts'

export type LightingPreset = 'studio' | 'bright' | 'dramatic' | 'flat'
export type BackgroundMode = 'auto' | 'dark' | 'light' | 'checker'
export type ColorScheme = 'light' | 'dark'

export type ViewerState = {
  projection: CameraProjection
  preset: CameraPreset
  wireframe: boolean
  grid: boolean
  axes: boolean
  bounds: boolean
  autorotate: boolean
  lighting: LightingPreset
  background: BackgroundMode
  animations: number
  clipIndex: number
  playing: boolean
  time: number
  duration: number
  speed: number
}

export type ViewerOptions = {
  colorScheme: ColorScheme
  /** Called when the GPU context is lost and then restored, so the model can be reloaded. */
  onContextRestored?: () => void
  onState?: (state: ViewerState) => void
}

const MODEL_BOX_LIMIT = 1e6

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

function disposeMaterialList(material: THREE.Material | THREE.Material[] | undefined): void {
  for (const entry of Array.isArray(material) ? material : material ? [material] : []) {
    entry.dispose()
  }
}

function toVec3(value: THREE.Vector3): Vec3 {
  return [value.x, value.y, value.z]
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const

/**
 * A snapshot is only worth saving when the canvas really produced a PNG: `toDataURL` returns
 * `data:,` for an empty canvas, and a lost or tainted canvas can hand back something else.
 */
function hasPngSignature(bytes: Uint8Array): boolean {
  if (bytes.byteLength < PNG_SIGNATURE.length) {
    return false
  }
  for (let index = 0; index < PNG_SIGNATURE.length; index += 1) {
    if (bytes[index] !== PNG_SIGNATURE[index]) {
      return false
    }
  }
  return true
}

function readCssColor(variable: string, fallback: THREE.Color): THREE.Color {
  if (typeof document === 'undefined') {
    return fallback
  }
  const raw = getComputedStyle(document.documentElement).getPropertyValue(variable).trim()
  if (!raw || !/^(?:#|rgb)/i.test(raw)) {
    return fallback
  }
  // Some Orca tokens are translucent (`rgba(...)`); Three colours are opaque, so drop the alpha.
  const opaque = raw.replace(
    /^rgba\(\s*([^,\s]+)[,\s]+([^,\s]+)[,\s]+([^,\s)]+)[^)]*\)$/i,
    'rgb($1, $2, $3)'
  )
  try {
    return new THREE.Color(opaque)
  } catch {
    return fallback
  }
}

function makeCheckerTexture(): THREE.CanvasTexture {
  const size = 512
  const cell = 64
  const canvas = document.createElement('canvas')
  canvas.width = size
  canvas.height = size
  const context = canvas.getContext('2d')
  if (context) {
    context.fillStyle = '#e9edf2'
    context.fillRect(0, 0, size, size)
    context.fillStyle = '#cfd6df'
    for (let y = 0; y < size; y += cell) {
      for (let x = 0; x < size; x += cell) {
        if (((x / cell) + (y / cell)) % 2 === 0) {
          context.fillRect(x, y, cell, cell)
        }
      }
    }
  }
  const texture = new THREE.CanvasTexture(canvas)
  texture.colorSpace = THREE.SRGBColorSpace
  texture.wrapS = THREE.RepeatWrapping
  texture.wrapT = THREE.RepeatWrapping
  texture.repeat.set(2, 2)
  return texture
}

type CameraTransition = {
  fromPosition: THREE.Vector3
  toPosition: THREE.Vector3
  fromTarget: THREE.Vector3
  toTarget: THREE.Vector3
  started: number
  duration: number
  /**
   * The exact fit to install once the camera arrives: near/far, up vector, orthographic frustum
   * and zoom, and the controls' minimum distance. Set by both preset framing and node focus.
   */
  targetFit: CameraFit
}

export class ModelViewer {
  readonly renderer: THREE.WebGLRenderer

  private container: HTMLElement | null = null
  private readonly scene = new THREE.Scene()
  private readonly perspectiveCamera: THREE.PerspectiveCamera
  private readonly orthographicCamera: THREE.OrthographicCamera
  private readonly controls: OrbitControls
  private readonly modelSlot = new THREE.Group()
  private readonly helpers = new THREE.Group()
  private readonly lightRig = new THREE.Group()
  private readonly shadowPlane: THREE.Mesh

  private state: ViewerState = {
    projection: 'perspective',
    preset: 'iso',
    wireframe: false,
    grid: true,
    axes: true,
    bounds: false,
    autorotate: false,
    lighting: 'studio',
    background: 'auto',
    animations: 0,
    clipIndex: 0,
    playing: false,
    time: 0,
    duration: 0,
    speed: 1
  }

  private colorScheme: ColorScheme
  private model: LoadedModel | null = null
  private modelBox: BoundingBoxLike = { min: [-1, -1, -1], max: [1, 1, 1] }
  /**
   * The box the camera is currently framed on: the whole model, or the focused node. The
   * orthographic frustum is recomputed from this box on resize, so a window resize keeps a
   * focused node framed instead of snapping back to the whole model.
   */
  private activeFitBox: BoundingBoxLike = { min: [-1, -1, -1], max: [1, 1, 1] }
  private readonly wireframeFlags = new WeakMap<THREE.Material, boolean>()
  /** Every object in the model by uuid, built once per model so lookups are O(1). */
  private readonly nodeIndex = new Map<string, THREE.Object3D>()
  /** The exact material(s) each highlighted mesh had before it was cloned. */
  private readonly highlightOriginals = new Map<THREE.Mesh, THREE.Material | THREE.Material[]>()
  /** The per-mesh clones used while a node is highlighted; disposed on clear. */
  private readonly highlightClones: THREE.Material[] = []
  private grid: THREE.GridHelper | null = null
  private axes: THREE.AxesHelper | null = null
  private bounds: THREE.Box3Helper | null = null
  private checkerTexture: THREE.CanvasTexture | null = null
  private environmentTarget: THREE.WebGLRenderTarget | null = null
  private environmentTexture: THREE.Texture | null = null
  private pmrem: THREE.PMREMGenerator | null = null
  private mixer: THREE.AnimationMixer | null = null
  private action: THREE.AnimationAction | null = null
  private transition: CameraTransition | null = null
  private lastFrameTime = 0
  private disposed = false
  private contextLost = false
  private readonly scheduler: FrameScheduler
  private readonly onState?: (state: ViewerState) => void
  private readonly onContextRestored?: () => void
  private readonly onVisibilityChange = (): void => {
    if (document.visibilityState === 'hidden') {
      this.cancelFrame()
    } else {
      this.requestRender()
    }
  }
  private readonly onContextLost = (event: Event): void => {
    event.preventDefault()
    this.contextLost = true
    this.cancelFrame()
  }
  private readonly onContextRestoredEvent = (): void => {
    this.contextLost = false
    // The old render target and PMREM belong to the dead context; rebuild them from scratch.
    this.prepareEnvironment(true)
    this.applyLighting(this.state.lighting)
    this.applyBackground()
    this.applyHelperColors()
    this.requestRender()
    this.onContextRestored?.()
  }

  constructor(options: ViewerOptions) {
    this.colorScheme = options.colorScheme
    this.onState = options.onState
    this.onContextRestored = options.onContextRestored
    this.scheduler = new FrameScheduler({
      requestFrame: (callback) => requestAnimationFrame(callback),
      cancelFrame: (id) => cancelAnimationFrame(id),
      isHidden: () =>
        typeof document !== 'undefined' && document.visibilityState === 'hidden',
      renderFrame: (time) => this.renderTick(time)
    })

    this.renderer = new THREE.WebGLRenderer({
      antialias: true,
      alpha: false,
      powerPreference: 'default'
    })
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2))
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping
    this.renderer.toneMappingExposure = 1
    this.renderer.outputColorSpace = THREE.SRGBColorSpace
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap
    this.renderer.domElement.className = 'viewer-canvas'
    this.renderer.domElement.setAttribute('aria-label', '3D model viewport')

    const { width, height } = this.size()
    this.perspectiveCamera = new THREE.PerspectiveCamera(45, width / height, 0.01, 1000)
    this.perspectiveCamera.position.set(3, 2, 4)
    this.orthographicCamera = new THREE.OrthographicCamera(
      -height / 2,
      height / 2,
      width / 2,
      -width / 2,
      0.01,
      1000
    )
    this.orthographicCamera.position.copy(this.perspectiveCamera.position)

    this.controls = new OrbitControls(this.perspectiveCamera, this.renderer.domElement)
    this.controls.enableDamping = true
    this.controls.dampingFactor = 0.08
    this.controls.screenSpacePanning = true
    this.controls.minDistance = 1e-4
    this.controls.maxDistance = 1e6
    this.controls.autoRotateSpeed = 1.4
    this.controls.addEventListener('change', () => this.requestRender())
    this.controls.addEventListener('start', () => {
      this.transition = null
    })

    this.scene.add(this.modelSlot, this.helpers, this.lightRig)
    this.shadowPlane = new THREE.Mesh(
      new THREE.PlaneGeometry(1, 1),
      new THREE.ShadowMaterial({ color: 0x000000, opacity: 0.22 })
    )
    this.shadowPlane.rotation.x = -Math.PI / 2
    this.shadowPlane.receiveShadow = true
    this.shadowPlane.visible = false
    this.helpers.add(this.shadowPlane)

    this.prepareEnvironment()
    this.applyLighting(this.state.lighting)
    this.applyBackground()
    this.applyProjection('perspective', false)
    this.resize()
    document.addEventListener('visibilitychange', this.onVisibilityChange)
    this.renderer.domElement.addEventListener('webglcontextlost', this.onContextLost)
    this.renderer.domElement.addEventListener('webglcontextrestored', this.onContextRestoredEvent)
    this.requestRender()
  }

  // ------------------------------------------------------------ public state

  getState(): ViewerState {
    return { ...this.state }
  }

  private setState(patch: Partial<ViewerState>): void {
    this.state = { ...this.state, ...patch }
    this.onState?.(this.getState())
  }

  setColorScheme(scheme: ColorScheme): void {
    this.colorScheme = scheme
    this.applyBackground()
    this.applyHelperColors()
    this.requestRender()
  }

  // ------------------------------------------------------------ model

  /** Replaces the model. `preserveCamera` keeps the current angle (used for hot reloads). */
  setModel(model: LoadedModel, preserveCamera: boolean): void {
    const hadModel = this.model !== null
    this.clearModel()
    this.model = model
    const box = new THREE.Box3().setFromObject(model.root)
    this.modelBox = box.isEmpty()
      ? { min: [-1, -1, -1], max: [1, 1, 1] }
      : { min: toVec3(box.min), max: toVec3(box.max) }
    this.activeFitBox = this.modelBox
    this.modelSlot.add(model.root)
    this.indexNodes(model.root)
    this.state = {
      ...this.state,
      animations: model.animations.length,
      clipIndex: 0,
      playing: false,
      time: 0,
      duration: model.animations[0]?.duration ?? 0,
      speed: 1
    }
    this.prepareAnimations()
    this.rebuildHelpers()
    this.applyWireframe(this.state.wireframe)
    this.applyLighting(this.state.lighting)
    if (preserveCamera && hadModel) {
      this.keepCameraFramed()
    } else {
      this.frameModel('iso', true)
    }
    this.onState?.(this.getState())
    this.requestRender()
  }

  private clearModel(): void {
    this.mixer?.stopAllAction()
    this.mixer = null
    this.action = null
    // Restore original materials before freeing them: clones are disposed separately.
    this.clearHighlight()
    this.nodeIndex.clear()
    if (this.model) {
      this.modelSlot.remove(this.model.root)
      disposeObject(this.model.root)
      revokeBlobUrls(this.model.blobUrls)
      this.model = null
    }
  }

  /** Builds the uuid -> object map the inspector's visibility and focus actions use. */
  private indexNodes(root: THREE.Object3D): void {
    this.nodeIndex.clear()
    this.nodeIndex.set(root.uuid, root)
    root.traverse((node) => {
      this.nodeIndex.set(node.uuid, node)
    })
  }

  private prepareAnimations(): void {
    const model = this.model
    if (!model || model.animations.length === 0) {
      this.mixer = null
      this.action = null
      return
    }
    this.mixer = new THREE.AnimationMixer(model.root)
    this.selectClip(0, false)
  }

  /**
   * Builds the image-based lighting. `force` throws away the previous PMREM and render target,
   * which is what a restored WebGL context needs: they pointed at objects the old context owned.
   */
  private prepareEnvironment(force = false): void {
    if (force) {
      try {
        this.environmentTarget?.dispose()
      } catch {
        // The context that owned the target is gone; disposing is best effort.
      }
      try {
        this.pmrem?.dispose()
      } catch {
        // Same: a lost context cannot free its GPU objects, and three already dropped them.
      }
      this.environmentTarget = null
      this.pmrem = null
      this.environmentTexture = null
    } else if (this.pmrem) {
      return
    }
    try {
      this.pmrem = new THREE.PMREMGenerator(this.renderer)
      this.pmrem.compileEquirectangularShader()
      const room = new RoomEnvironment()
      try {
        this.environmentTarget = this.pmrem.fromScene(room, 0.04)
      } finally {
        room.dispose()
      }
      this.environmentTexture = this.environmentTarget.texture
    } catch {
      this.environmentTarget = null
      this.environmentTexture = null
    }
  }

  // ------------------------------------------------------------ camera

  private get camera(): THREE.Camera {
    return this.state.projection === 'orthographic' ? this.orthographicCamera : this.perspectiveCamera
  }

  private updateActiveCamera(fit: CameraFit): void {
    const position = new THREE.Vector3(...fit.position)
    const target = new THREE.Vector3(...fit.target)
    if (this.state.projection === 'orthographic') {
      const aspect = this.aspect()
      const height = Math.max(fit.height, 1e-4)
      const width = Math.max(fit.width, height * aspect)
      this.orthographicCamera.left = -width / 2
      this.orthographicCamera.right = width / 2
      this.orthographicCamera.top = height / 2
      this.orthographicCamera.bottom = -height / 2
      this.orthographicCamera.near = fit.near
      this.orthographicCamera.far = fit.far
      this.orthographicCamera.position.copy(position)
      this.orthographicCamera.up.set(...fit.up)
      this.orthographicCamera.lookAt(target)
      this.orthographicCamera.updateProjectionMatrix()
    } else {
      this.perspectiveCamera.fov = fit.fovDeg
      this.perspectiveCamera.aspect = this.aspect()
      this.perspectiveCamera.near = fit.near
      this.perspectiveCamera.far = fit.far
      this.perspectiveCamera.position.copy(position)
      this.perspectiveCamera.up.set(...fit.up)
      this.perspectiveCamera.lookAt(target)
      this.perspectiveCamera.updateProjectionMatrix()
    }
  }

  private attachControls(camera: THREE.Camera, target: THREE.Vector3): void {
    ;(this.controls as unknown as { object: THREE.Camera }).object = camera
    this.controls.target.copy(target)
    this.controls.update()
  }

  private aspect(): number {
    const { width, height } = this.size()
    return width > 0 && height > 0 ? width / height : 1
  }

  private fitFor(preset: CameraPreset): CameraFit {
    return computeCameraFit(this.modelBox, preset, {
      projection: this.state.projection,
      aspect: this.aspect(),
      fovDeg: 45
    })
  }

  /** Fits any box (the model, or the focused node) along the view direction currently on screen. */
  private fitForBox(box: BoundingBoxLike): CameraFit {
    const offset = this.camera.position.clone().sub(this.controls.target)
    if (offset.length() < 1e-6) {
      offset.set(1, 0.85, 1)
    }
    return computeCameraFit(box, this.state.preset, {
      projection: this.state.projection,
      aspect: this.aspect(),
      fovDeg: this.perspectiveCamera.fov,
      direction: toVec3(offset.normalize())
    })
  }

  /**
   * The closest the camera may get to the target for a fit. Kept well inside the framed distance
   * so OrbitControls never pulls the camera in on the frame after a preset change.
   */
  private minDistanceFor(fit: CameraFit): number {
    return Math.max(1e-6, Math.min(fit.near * 2, fit.radius * 0.1, fit.distance * 0.5))
  }

  /**
   * Installs the exact frustum, up vector, zoom and minimum distance a fit describes, without
   * animating. Shared by immediate framing and by the end of an animated transition, so a preset
   * change after `focusNode()` always lands on the same, model-sized view.
   */
  private settleFit(fit: CameraFit): void {
    const camera = this.camera
    camera.up.set(...fit.up)
    // `applyNearFar` and `applyOrthographicFrustum` refresh each projection matrix they touch.
    this.applyNearFar(fit.near, fit.far)
    if (this.state.projection === 'orthographic') {
      // A focused node's fitted frustum must not inherit the user's wheel zoom.
      this.orthographicCamera.zoom = 1
      this.applyOrthographicFrustum(fit.width, fit.height)
    }
    this.controls.minDistance = this.minDistanceFor(fit)
  }

  /** Frames the model from a preset, animating the move unless it is the first load. */
  frameModel(preset: CameraPreset, immediate = false): void {
    const fit = this.fitFor(preset)
    if (!isFiniteFit(fit)) {
      return
    }
    // Back to the whole model: whatever node was focused, the model box is framed again.
    this.activeFitBox = this.modelBox
    this.orthographicCamera.zoom = 1
    if (immediate) {
      this.transition = null
      this.updateActiveCamera(fit)
      this.controls.minDistance = this.minDistanceFor(fit)
      this.attachControls(this.camera, new THREE.Vector3(...fit.target))
    } else {
      const camera = this.camera
      camera.up.set(...fit.up)
      // Widen the travelling frustum to cover both the view we leave and the one we land on;
      // the exact model-sized near/far/up is installed when the transition finishes.
      this.applyNearFar(Math.min(this.activeNear(), fit.near), Math.max(this.activeFar(), fit.far))
      this.transition = {
        fromPosition: camera.position.clone(),
        toPosition: new THREE.Vector3(...fit.position),
        fromTarget: this.controls.target.clone(),
        toTarget: new THREE.Vector3(...fit.target),
        started: performance.now(),
        duration: 420,
        targetFit: fit
      }
      if (this.state.projection === 'orthographic') {
        this.applyOrthographicFrustum(fit.width, fit.height)
      } else {
        this.perspectiveCamera.fov = fit.fovDeg
        this.perspectiveCamera.updateProjectionMatrix()
      }
    }
    this.state = { ...this.state, preset }
    this.onState?.(this.getState())
    this.requestRender()
  }

  /** Keeps the current angle after a reload, only widening near/far for the new size. */
  private keepCameraFramed(): void {
    const camera = this.camera
    const target = this.controls.target.clone()
    const direction = camera.position.clone().sub(target)
    const distance = Math.max(direction.length(), 1e-4)
    const { radius } = boxMetrics(this.modelBox)
    if (distance < radius * 0.2) {
      direction.set(1, 0.85, 1).multiplyScalar(radius * 2.5)
    }
    camera.position.copy(target).add(direction)
    const near = Math.max(distance - radius * 4, radius * 0.01, 1e-5)
    const far = Math.max(distance + radius * 8, radius * 8 + 1)
    if (this.state.projection === 'orthographic') {
      const height = Math.max(radius * 2.4, 1e-3)
      const width = height * this.aspect()
      this.orthographicCamera.left = -width / 2
      this.orthographicCamera.right = width / 2
      this.orthographicCamera.top = height / 2
      this.orthographicCamera.bottom = -height / 2
      this.orthographicCamera.near = near
      this.orthographicCamera.far = far
      this.orthographicCamera.updateProjectionMatrix()
    } else {
      this.perspectiveCamera.near = near
      this.perspectiveCamera.far = far
      this.perspectiveCamera.updateProjectionMatrix()
    }
    this.controls.update()
    this.requestRender()
  }

  private applyProjection(projection: CameraProjection, frame: boolean): void {
    const previous = this.camera
    const target = this.controls.target.clone()
    const direction = previous.position.clone().sub(target)
    if (direction.length() < 1e-5) {
      direction.set(1, 0.85, 1)
    }
    this.state = { ...this.state, projection }
    const next = projection === 'orthographic' ? this.orthographicCamera : this.perspectiveCamera
    next.position.copy(target).add(direction)
    next.up.copy(previous.up)
    if (projection === 'orthographic') {
      const height = Math.max(direction.length() * 0.9, 1e-3)
      const width = height * this.aspect()
      this.orthographicCamera.left = -width / 2
      this.orthographicCamera.right = width / 2
      this.orthographicCamera.top = height / 2
      this.orthographicCamera.bottom = -height / 2
      this.orthographicCamera.updateProjectionMatrix()
    } else {
      this.perspectiveCamera.aspect = this.aspect()
      this.perspectiveCamera.updateProjectionMatrix()
    }
    next.lookAt(target)
    this.attachControls(next, target)
    if (frame) {
      const fit = this.fitFor(this.state.preset)
      if (isFiniteFit(fit)) {
        // Framing the whole model again: resize must follow the model box, not a focused node.
        this.activeFitBox = this.modelBox
        this.orthographicCamera.zoom = 1
        this.updateActiveCamera(fit)
        this.controls.minDistance = this.minDistanceFor(fit)
        this.attachControls(this.camera, new THREE.Vector3(...fit.target))
      }
    }
    this.onState?.(this.getState())
    this.requestRender()
  }

  toggleProjection(): void {
    this.applyProjection(this.state.projection === 'perspective' ? 'orthographic' : 'perspective', true)
  }

  setPreset(preset: CameraPreset): void {
    this.frameModel(preset, false)
  }

  /**
   * Moves the camera to look at one node of the scene tree, fitting that node's own box along the
   * current view direction. A tiny node inside a large model needs its own near plane: keeping
   * the model-wide `near` would clip the node out of the picture entirely.
   */
  focusNode(id: string): void {
    const node = this.nodeIndex.get(id) ?? this.model?.root.getObjectByProperty('uuid', id)
    if (!node) {
      return
    }
    this.highlightNode(id)
    const box = new THREE.Box3().setFromObject(node)
    if (box.isEmpty()) {
      this.requestRender()
      return
    }
    const camera = this.camera
    const direction = camera.position.clone().sub(this.controls.target)
    if (direction.length() < 1e-6) {
      direction.set(1, 0.85, 1)
    }
    direction.normalize()
    const nodeBox: BoundingBoxLike = { min: toVec3(box.min), max: toVec3(box.max) }
    const fit = computeCameraFit(
      nodeBox,
      this.state.preset,
      {
        projection: this.state.projection,
        aspect: this.aspect(),
        fovDeg: this.perspectiveCamera.fov,
        direction: toVec3(direction)
      }
    )
    if (!isFiniteFit(fit) || fit.distance <= 0) {
      this.requestRender()
      return
    }
    const oldDistance = Math.max(camera.position.distanceTo(this.controls.target), 1e-6)
    // Keep the travelling camera's frustum permissive while it flies in; the exact node-sized
    // near/far is installed when the transition lands.
    const near = Math.min(this.activeNear(), fit.near, Math.max(oldDistance * 0.01, 1e-6))
    const far = Math.max(this.activeFar(), fit.far, oldDistance + fit.radius * 8)
    this.applyNearFar(near, far)
    this.activeFitBox = nodeBox
    // A node-sized frustum is meaningless with the model-wide wheel zoom still applied.
    this.orthographicCamera.zoom = 1
    const target = new THREE.Vector3(...fit.target)
    this.transition = {
      fromPosition: camera.position.clone(),
      toPosition: new THREE.Vector3(...fit.position),
      fromTarget: this.controls.target.clone(),
      toTarget: target,
      started: performance.now(),
      duration: 380,
      targetFit: fit
    }
    if (this.state.projection === 'orthographic') {
      this.applyOrthographicFrustum(fit.width, fit.height)
    }
    this.controls.minDistance = this.minDistanceFor(fit)
    this.requestRender()
  }

  private activeNear(): number {
    return this.state.projection === 'orthographic'
      ? this.orthographicCamera.near
      : this.perspectiveCamera.near
  }

  private activeFar(): number {
    return this.state.projection === 'orthographic'
      ? this.orthographicCamera.far
      : this.perspectiveCamera.far
  }

  private applyNearFar(near: number, far: number): void {
    const nearValue = Math.max(near, 1e-6)
    const farValue = Math.max(far, nearValue * 2)
    const perspective = this.perspectiveCamera
    perspective.near = nearValue
    perspective.far = farValue
    perspective.updateProjectionMatrix()
    const orthographic = this.orthographicCamera
    orthographic.near = nearValue
    orthographic.far = farValue
    orthographic.updateProjectionMatrix()
  }

  private applyOrthographicFrustum(width: number, height: number): void {
    const aspect = this.aspect()
    let nextHeight = Math.max(height, 1e-5)
    let nextWidth = Math.max(width, 1e-5)
    if (nextWidth / nextHeight > aspect) {
      nextHeight = nextWidth / aspect
    } else {
      nextWidth = nextHeight * aspect
    }
    this.orthographicCamera.left = -nextWidth / 2
    this.orthographicCamera.right = nextWidth / 2
    this.orthographicCamera.top = nextHeight / 2
    this.orthographicCamera.bottom = -nextHeight / 2
    this.orthographicCamera.updateProjectionMatrix()
  }

  /** Lands the animated camera on the exact fit it was aiming at, recomputed for the live viewport. */
  private applySettledFrustum(transition: CameraTransition): void {
    const direction = transition.toPosition.clone().sub(transition.toTarget)
    const fresh =
      direction.length() >= 1e-6
        ? computeCameraFit(this.activeFitBox, transition.targetFit.preset, {
            projection: this.state.projection,
            aspect: this.aspect(),
            fovDeg: this.perspectiveCamera.fov,
            direction: toVec3(direction.normalize())
          })
        : transition.targetFit
    this.settleFit(isFiniteFit(fresh) ? fresh : transition.targetFit)
    this.camera.lookAt(this.controls.target)
  }

  /**
   * Highlights a node without touching the model's own materials: each mesh in the subtree gets
   * its own cloned material tinted with the accent colour, so meshes that share a material with
   * other parts of the scene are left alone. The exact originals are restored on clear.
   */
  private highlightNode(id: string): void {
    this.clearHighlight()
    const object = this.nodeIndex.get(id) ?? this.model?.root.getObjectByProperty('uuid', id)
    if (!object) {
      return
    }
    object.traverse((node) => {
      const mesh = node as THREE.Mesh
      if (!mesh.isMesh || !mesh.material) {
        return
      }
      const source = mesh.material
      const originals = Array.isArray(source) ? source : [source]
      const clones = originals.map((entry) => {
        // Record the pre-highlight flag on the original *before* cloning: a clone made while
        // wireframe is ON would otherwise be remembered as "originally wireframed" and stay
        // stuck when wireframe is turned off.
        this.rememberWireframeFlag(entry)
        const clone = entry.clone()
        this.wireframeFlags.set(clone, this.wireframeFlags.get(entry) ?? false)
        const standard = clone as THREE.MeshStandardMaterial
        if (standard.emissive) {
          standard.emissive.set(0x38bdf8)
          const intensity = Number.isFinite(standard.emissiveIntensity)
            ? standard.emissiveIntensity
            : 1
          standard.emissiveIntensity = Math.max(intensity, 0.35)
        }
        this.highlightClones.push(clone)
        return clone
      })
      this.highlightOriginals.set(mesh, source)
      mesh.material = Array.isArray(source) ? clones : clones[0]
    })
    this.requestRender()
  }

  /** Restores every highlighted mesh's original material and frees the clones. */
  private clearHighlight(): void {
    for (const [mesh, material] of this.highlightOriginals) {
      mesh.material = material
    }
    this.highlightOriginals.clear()
    for (const clone of this.highlightClones) {
      clone.dispose()
    }
    this.highlightClones.length = 0
  }

  // ------------------------------------------------------------ helpers & visuals

  private rebuildHelpers(): void {
    if (this.grid) {
      this.helpers.remove(this.grid)
      this.grid.geometry.dispose()
      disposeMaterialList(this.grid.material)
      this.grid = null
    }
    if (this.axes) {
      this.helpers.remove(this.axes)
      this.axes.geometry.dispose()
      disposeMaterialList(this.axes.material)
      this.axes = null
    }
    if (this.bounds) {
      this.helpers.remove(this.bounds)
      this.bounds.geometry.dispose()
      disposeMaterialList(this.bounds.material)
      this.bounds = null
    }
    const { size, radius } = boxMetrics(this.modelBox)
    const extent = Math.max(size[0], size[2], radius * 2, 1e-3)
    const divisions = 20
    const step = extent / divisions
    this.grid = new THREE.GridHelper(extent, divisions, 0x9aa7b8, 0x6c7787)
    this.grid.position.y = 0
    this.helpers.add(this.grid)
    this.axes = new THREE.AxesHelper(Math.max(radius * 0.45, step))
    this.helpers.add(this.axes)
    const box = new THREE.Box3(new THREE.Vector3(...this.modelBox.min), new THREE.Vector3(...this.modelBox.max))
    this.bounds = new THREE.Box3Helper(box, 0x38bdf8)
    this.helpers.add(this.bounds)
    this.grid.visible = this.state.grid
    this.axes.visible = this.state.axes
    this.bounds.visible = this.state.bounds
    this.shadowPlane.scale.setScalar(Math.max(extent * 2.2, 1))
    this.shadowPlane.position.y = -Math.max(radius * 0.001, 1e-4)
    this.applyHelperColors()
  }

  private applyHelperColors(): void {
    // Contrast follows the colour actually painted behind the grid: "checker" and an explicit
    // light background are light even in a dark theme, and "auto" follows the theme.
    const mode = this.state.background
    const light =
      mode === 'light' || mode === 'checker' || (mode === 'auto' && this.colorScheme === 'light')
    const grid = this.grid
    if (grid) {
      const materials = Array.isArray(grid.material) ? grid.material : [grid.material]
      for (const material of materials) {
        const line = material as THREE.LineBasicMaterial
        // GridHelper paints its two colours per vertex; a flat colour follows the theme instead.
        line.vertexColors = false
        line.color.set(light ? 0xc6ced8 : 0x2b3541)
        line.transparent = true
        line.opacity = light ? 0.9 : 0.95
        line.needsUpdate = true
      }
    }
    const accent = readCssColor('--orca-accent', new THREE.Color(0x38bdf8))
    if (this.bounds) {
      ;(this.bounds.material as THREE.LineBasicMaterial).color.copy(accent)
    }
  }

  private clearLights(): void {
    for (const child of [...this.lightRig.children]) {
      this.lightRig.remove(child)
      const light = child as THREE.Light
      if (light.isLight) {
        try {
          light.dispose?.()
        } catch {
          // A light without a disposable shadow map, or one already released.
        }
      }
    }
  }

  private fitShadowCamera(light: THREE.DirectionalLight): void {
    const { radius } = boxMetrics(this.modelBox)
    const camera = light.shadow.camera
    const extent = Math.max(radius * 2.5, 1e-3)
    camera.left = -extent
    camera.right = extent
    camera.top = extent
    camera.bottom = -extent
    camera.near = 1e-3
    camera.far = Math.max(radius * 12, 10)
    camera.updateProjectionMatrix()
  }

  applyLighting(preset: LightingPreset): void {
    this.state = { ...this.state, lighting: preset }
    this.clearLights()
    const shadows = preset === 'dramatic'
    const environment = preset === 'flat' ? null : this.environmentTexture
    this.scene.environment = environment
    this.scene.environmentIntensity = preset === 'bright' ? 1.35 : preset === 'studio' ? 0.95 : preset === 'dramatic' ? 0.35 : 0

    if (preset === 'studio') {
      this.lightRig.add(new THREE.HemisphereLight(0xffffff, 0x4a5361, 1.05))
      const key = new THREE.DirectionalLight(0xffffff, 2.2)
      key.position.set(4, 7, 6)
      const rim = new THREE.DirectionalLight(0x93c5fd, 1.1)
      rim.position.set(-6, 4, -6)
      this.lightRig.add(key, rim)
    } else if (preset === 'bright') {
      this.lightRig.add(new THREE.HemisphereLight(0xffffff, 0x5b6673, 1.6))
      const key = new THREE.DirectionalLight(0xffffff, 2.6)
      key.position.set(5, 8, 5)
      const fill = new THREE.DirectionalLight(0xffffff, 1.4)
      fill.position.set(-5, 3, 4)
      const back = new THREE.DirectionalLight(0xffffff, 0.9)
      back.position.set(0, 5, -7)
      this.lightRig.add(key, fill, back)
    } else if (preset === 'dramatic') {
      this.lightRig.add(new THREE.AmbientLight(0xb9c7d9, 0.22))
      const key = new THREE.DirectionalLight(0xfff4e2, 4)
      key.position.set(5, 9, 4)
      key.castShadow = true
      key.shadow.mapSize.set(1024, 1024)
      key.shadow.bias = -0.0008
      this.fitShadowCamera(key)
      const rim = new THREE.DirectionalLight(0x7dd3fc, 0.7)
      rim.position.set(-6, 3, -6)
      this.lightRig.add(key, rim)
    } else {
      this.lightRig.add(new THREE.AmbientLight(0xffffff, 2.6))
    }

    this.shadowPlane.visible = shadows
    this.renderer.shadowMap.enabled = shadows
    if (shadows) {
      this.model?.root.traverse((node) => {
        const mesh = node as THREE.Mesh
        if (mesh.isMesh) {
          mesh.castShadow = true
          mesh.receiveShadow = true
        }
      })
    }
    this.markMaterialsDirty()
    this.onState?.(this.getState())
    this.requestRender()
  }

  setLighting(preset: LightingPreset): void {
    this.applyLighting(preset)
  }

  applyBackground(): void {
    const mode = this.state.background
    const dark = mode === 'dark' || (mode === 'auto' && this.colorScheme === 'dark')
    if (mode === 'checker') {
      if (!this.checkerTexture) {
        this.checkerTexture = makeCheckerTexture()
      }
      this.scene.background = this.checkerTexture
    } else {
      const background = readCssColor(
        '--orca-background',
        new THREE.Color(dark ? 0x0f1319 : 0xf4f6f9)
      )
      if (dark) {
        this.scene.background = new THREE.Color(0x0f1319).lerp(background, 0.35)
      } else {
        this.scene.background = new THREE.Color(0xf7f9fb).lerp(background, 0.35)
      }
    }
    this.applyHelperColors()
    this.onState?.(this.getState())
    this.requestRender()
  }

  setBackground(mode: BackgroundMode): void {
    this.state = { ...this.state, background: mode }
    this.applyBackground()
  }

  // ------------------------------------------------------------ display toggles

  private markMaterialsDirty(): void {
    this.forEachMaterial((material) => {
      material.needsUpdate = true
    })
  }

  /** Visits every distinct material the model renders with, clones included. */
  private forEachMaterial(visit: (material: THREE.Material) => void): void {
    const seen = new Set<THREE.Material>()
    const visitList = (material: THREE.Material | THREE.Material[] | undefined): void => {
      for (const entry of Array.isArray(material) ? material : material ? [material] : []) {
        if (entry && !seen.has(entry)) {
          seen.add(entry)
          visit(entry)
        }
      }
    }
    this.model?.root.traverse((node) => {
      visitList((node as THREE.Mesh).material)
    })
    for (const originals of this.highlightOriginals.values()) {
      visitList(originals)
    }
  }

  /** Seeds `wireframeFlags` with a material's current flag, once per material. */
  private rememberWireframeFlag(material: THREE.Material): void {
    if ('wireframe' in material && !this.wireframeFlags.has(material)) {
      this.wireframeFlags.set(
        material,
        Boolean((material as THREE.MeshStandardMaterial).wireframe)
      )
    }
  }

  applyWireframe(enabled: boolean): void {
    this.state = { ...this.state, wireframe: enabled }
    // `forEachMaterial` visits the highlighted clones (they are the meshes' current materials)
    // *and* the saved originals, so clearing a highlight restores the wireframe state on screen.
    this.forEachMaterial((material) => {
      const standard = material as THREE.MeshStandardMaterial
      if (!('wireframe' in standard)) {
        return
      }
      this.rememberWireframeFlag(standard)
      standard.wireframe = enabled ? true : (this.wireframeFlags.get(standard) ?? false)
    })
    this.onState?.(this.getState())
    this.requestRender()
  }

  toggleWireframe(): void {
    this.applyWireframe(!this.state.wireframe)
  }

  setGrid(visible: boolean): void {
    this.state = { ...this.state, grid: visible }
    if (this.grid) {
      this.grid.visible = visible
    }
    this.onState?.(this.getState())
    this.requestRender()
  }

  setAxes(visible: boolean): void {
    this.state = { ...this.state, axes: visible }
    if (this.axes) {
      this.axes.visible = visible
    }
    this.onState?.(this.getState())
    this.requestRender()
  }

  setBounds(visible: boolean): void {
    this.state = { ...this.state, bounds: visible }
    if (this.bounds) {
      this.bounds.visible = visible
    }
    this.onState?.(this.getState())
    this.requestRender()
  }

  setAutoRotate(enabled: boolean): void {
    this.state = { ...this.state, autorotate: enabled }
    this.controls.autoRotate = enabled
    this.onState?.(this.getState())
    this.requestRender()
  }

  toggleAutoRotate(): void {
    this.setAutoRotate(!this.state.autorotate)
  }

  setNodeVisible(id: string, visible: boolean): void {
    const object = this.nodeIndex.get(id)
    if (!object) {
      return
    }
    object.visible = visible
    this.requestRender()
  }

  // ------------------------------------------------------------ animation

  private clips(): THREE.AnimationClip[] {
    return this.model?.animations ?? []
  }

  selectClip(index: number, autoplay = true): void {
    const clips = this.clips()
    if (!this.mixer || clips.length === 0) {
      return
    }
    const next = clamp(Math.round(index), 0, clips.length - 1)
    this.action?.stop()
    const clip = clips[next] as THREE.AnimationClip
    this.action = this.mixer.clipAction(clip)
    this.action.setLoop(THREE.LoopRepeat, Infinity)
    this.action.play()
    this.state = {
      ...this.state,
      clipIndex: next,
      duration: clip.duration,
      time: 0,
      playing: autoplay
    }
    this.action.paused = !autoplay
    this.onState?.(this.getState())
    this.requestRender()
  }

  play(): void {
    if (!this.action) {
      return
    }
    this.action.paused = false
    this.state = { ...this.state, playing: true }
    this.onState?.(this.getState())
    this.requestRender()
  }

  pause(): void {
    this.action && (this.action.paused = true)
    this.state = { ...this.state, playing: false }
    this.onState?.(this.getState())
    this.requestRender()
  }

  togglePlayback(): void {
    if (this.state.playing) {
      this.pause()
    } else {
      this.play()
    }
  }

  seek(time: number): void {
    if (!this.mixer || !this.action) {
      return
    }
    const duration = this.state.duration || this.action.getClip().duration
    const clamped = clamp(time, 0, duration)
    this.action.time = clamped
    this.mixer.update(0)
    this.state = { ...this.state, time: clamped }
    this.onState?.(this.getState())
    this.requestRender()
  }

  setSpeed(speed: number): void {
    const next = clamp(speed, 0.05, 8)
    if (this.mixer) {
      this.mixer.timeScale = next
    }
    this.state = { ...this.state, speed: next }
    this.onState?.(this.getState())
    this.requestRender()
  }

  // ------------------------------------------------------------ render loop

  resize(): void {
    const { width, height } = this.size()
    this.renderer.setSize(width, height, false)
    this.perspectiveCamera.aspect = width / height
    this.perspectiveCamera.updateProjectionMatrix()
    // Frame the box that is actually on screen (the focused node, when there is one) and keep
    // the orthographic wheel zoom exactly as the user left it.
    const fit = this.fitForBox(this.activeFitBox)
    const halfHeight = Math.max((fit.height || 1) / 2, 1e-4)
    const halfWidth = halfHeight * (width / height)
    this.orthographicCamera.left = -halfWidth
    this.orthographicCamera.right = halfWidth
    this.orthographicCamera.top = halfHeight
    this.orthographicCamera.bottom = -halfHeight
    this.orthographicCamera.updateProjectionMatrix()
    this.requestRender()
  }

  requestRender(): void {
    if (this.disposed || this.contextLost) {
      return
    }
    this.scheduler.request()
  }

  private cancelFrame(): void {
    this.scheduler.cancel()
  }

  /**
   * Draws one frame and reports whether another is needed. Every scheduling request during the
   * frame (OrbitControls fires `'change'` from inside `update()`) is folded by the scheduler into
   * the single next frame, so no `requestAnimationFrame` handle is ever orphaned.
   */
  private renderTick(now: number): boolean {
    if (this.disposed || this.contextLost) {
      return false
    }
    const delta = this.lastFrameTime > 0 ? Math.min((now - this.lastFrameTime) / 1000, 0.1) : 1 / 60
    this.lastFrameTime = now
    let keepGoing = false

    if (this.transition) {
      const transition = this.transition
      const progress = clamp((now - transition.started) / transition.duration, 0, 1)
      const eased = progress < 1 ? 1 - Math.pow(1 - progress, 3) : 1
      const camera = this.camera
      camera.position.lerpVectors(transition.fromPosition, transition.toPosition, eased)
      this.controls.target.lerpVectors(transition.fromTarget, transition.toTarget, eased)
      camera.lookAt(this.controls.target)
      if (progress >= 1) {
        this.applySettledFrustum(transition)
        this.transition = null
      } else {
        keepGoing = true
      }
    }

    if (this.controls.update()) {
      keepGoing = true
    }
    // Auto-rotate has to keep spinning even when damping has settled and `update()` is a no-op.
    if (this.state.autorotate) {
      keepGoing = true
    }

    if (this.mixer && this.state.playing) {
      this.mixer.update(delta)
      const time = this.action?.time ?? 0
      this.state = { ...this.state, time }
      this.onState?.(this.getState())
      keepGoing = true
    }

    this.renderer.render(this.scene, this.camera)

    if (!keepGoing) {
      this.lastFrameTime = 0
    }
    return keepGoing
  }

  /** Renders one frame right now, without changing the loop. */
  renderNow(): void {
    if (this.disposed || this.contextLost) {
      return
    }
    this.renderer.render(this.scene, this.camera)
  }

  async snapshot(): Promise<Blob | null> {
    if (this.disposed || this.contextLost) {
      return null
    }
    this.renderNow()
    const canvas = this.renderer.domElement
    return new Promise((resolve) => {
      if (typeof canvas.toBlob !== 'function') {
        resolve(null)
        return
      }
      canvas.toBlob((blob) => resolve(blob), 'image/png')
    })
  }

  /**
   * Captures the current frame synchronously, so the caller can open Orca's save dialog inside
   * the click handler's transient user activation. `toBlob` + `blob.arrayBuffer()` are async and
   * would lose that activation before `files.saveAs` runs.
   */
  snapshotBytes(): Uint8Array | null {
    if (this.disposed || this.contextLost) {
      return null
    }
    try {
      this.renderNow()
      const canvas = this.renderer.domElement
      if (typeof canvas.toDataURL !== 'function') {
        return null
      }
      const dataUrl = canvas.toDataURL('image/png')
      const comma = dataUrl.indexOf(',')
      if (comma < 0) {
        return null
      }
      const base64 = dataUrl.slice(comma + 1)
      const binary = atob(base64)
      const bytes = new Uint8Array(binary.length)
      for (let index = 0; index < binary.length; index += 1) {
        bytes[index] = binary.charCodeAt(index)
      }
      if (!hasPngSignature(bytes)) {
        return null
      }
      return bytes
    } catch {
      // A tainted or lost canvas cannot be read; the caller shows the snapshot error.
      return null
    }
  }

  /** Puts the canvas into the editor layout and sizes it to the host. */
  mount(container: HTMLElement): void {
    this.container = container
    container.append(this.renderer.domElement)
    this.resize()
  }

  private size(): { width: number; height: number } {
    const container = this.container
    if (!container) {
      return { width: 1, height: 1 }
    }
    const rect = container.getBoundingClientRect()
    const width = Math.max(1, Math.round(rect.width || container.clientWidth || 1))
    const height = Math.max(1, Math.round(rect.height || container.clientHeight || 1))
    return { width, height }
  }

  /** The node tree of the loaded model, for the inspector. */
  getHierarchy(): SceneNodeInfo[] {
    return this.model?.hierarchy ?? []
  }

  getModelStats(): LoadedModel['stats'] | null {
    return this.model?.stats ?? null
  }

  dispose(): void {
    if (this.disposed) {
      return
    }
    this.disposed = true
    this.scheduler.dispose()
    document.removeEventListener('visibilitychange', this.onVisibilityChange)
    this.renderer.domElement.removeEventListener('webglcontextlost', this.onContextLost)
    this.renderer.domElement.removeEventListener('webglcontextrestored', this.onContextRestoredEvent)
    this.clearModel()
    this.clearLights()
    this.controls.dispose()
    if (this.grid) {
      this.helpers.remove(this.grid)
      this.grid.geometry.dispose()
      disposeMaterialList(this.grid.material)
      this.grid = null
    }
    if (this.axes) {
      this.helpers.remove(this.axes)
      this.axes.geometry.dispose()
      disposeMaterialList(this.axes.material)
      this.axes = null
    }
    if (this.bounds) {
      this.helpers.remove(this.bounds)
      this.bounds.geometry.dispose()
      disposeMaterialList(this.bounds.material)
      this.bounds = null
    }
    this.shadowPlane.geometry.dispose()
    ;(this.shadowPlane.material as THREE.Material).dispose()
    this.checkerTexture?.dispose()
    this.checkerTexture = null
    this.environmentTarget?.dispose()
    this.environmentTarget = null
    this.environmentTexture = null
    this.pmrem?.dispose()
    this.pmrem = null
    this.renderer.dispose()
    this.renderer.forceContextLoss()
    this.renderer.domElement.remove()
  }
}

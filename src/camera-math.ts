/**
 * Pure camera framing math, shared by the Three.js viewer and by tests that run in Node.
 * No Three.js imports: everything here is plain arrays and numbers.
 */

export type Vec3 = [number, number, number]

/** The axis-aligned box a loaded model occupies, in its own units. */
export type BoundingBoxLike = {
  min: Vec3
  max: Vec3
}

export type CameraPreset = 'iso' | 'front' | 'back' | 'left' | 'right' | 'top' | 'bottom'

export const CAMERA_PRESETS: readonly CameraPreset[] = [
  'iso',
  'front',
  'back',
  'left',
  'right',
  'top',
  'bottom'
]

export type CameraProjection = 'perspective' | 'orthographic'

export type CameraFitOptions = {
  projection?: CameraProjection
  /** Vertical field of view for a perspective camera, in degrees. */
  fovDeg?: number
  /** Viewport width / height. */
  aspect?: number
  /** Extra room around the model; 1.2 leaves ~20% margin. */
  padding?: number
  /**
   * A custom view direction (from the target towards the camera), used by node focus so a
   * sub-box is framed along the angle already on screen instead of a preset.
   */
  direction?: Vec3
}

export type CameraFit = {
  projection: CameraProjection
  preset: CameraPreset
  /** Camera position, world units. */
  position: Vec3
  /** Look-at point, world units. */
  target: Vec3
  up: Vec3
  near: number
  far: number
  /** Distance between position and target. */
  distance: number
  /** Radius of the model's bounding sphere, never 0. */
  radius: number
  fovDeg: number
  /** Orthographic frustum size, only for `orthographic`. */
  width: number
  height: number
}

/** Directions point from the target to the camera. */
const PRESET_DIRECTIONS: Record<CameraPreset, Vec3> = {
  iso: [1, 0.85, 1],
  front: [0, 0, 1],
  back: [0, 0, -1],
  left: [-1, 0, 0],
  right: [1, 0, 0],
  top: [0, 1, 0],
  bottom: [0, -1, 0]
}

/**
 * The camera's up vector. OrbitControls is built around a Y-up world, so up stays on Y, but a
 * perfectly vertical view direction would make `lookAt` (and OrbitControls' polar angle)
 * degenerate. Top and bottom therefore lean a hair towards +Z.
 */
function upFor(viewDirection: Vec3): Vec3 {
  const vertical = Math.abs(normalize(viewDirection)[1]) > 0.9999
  if (vertical) {
    return viewDirection[1] < 0 ? [0, -1, 1e-4] : [0, 1, 1e-4]
  }
  return [0, 1, 0]
}

/** The smallest radius a degenerate (flat, empty or point) model is framed with. */
export const MIN_RADIUS = 1e-3
export const DEFAULT_FOV_DEG = 45
export const DEFAULT_ASPECT = 1
export const DEFAULT_PADDING = 1.25

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

function finite(value: number, fallback: number): number {
  return Number.isFinite(value) ? value : fallback
}

function add(a: Vec3, b: Vec3): Vec3 {
  return [a[0] + b[0], a[1] + b[1], a[2] + b[2]]
}

function subtract(a: Vec3, b: Vec3): Vec3 {
  return [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
}

function scale(v: Vec3, factor: number): Vec3 {
  return [v[0] * factor, v[1] * factor, v[2] * factor]
}

function dot(a: Vec3, b: Vec3): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}

function cross(a: Vec3, b: Vec3): Vec3 {
  return [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0]
  ]
}

function lengthOf(v: Vec3): number {
  return Math.sqrt(dot(v, v))
}

function normalize(v: Vec3): Vec3 {
  const length = lengthOf(v)
  if (!Number.isFinite(length) || length < 1e-9) {
    return [0, 0, 1]
  }
  return scale(v, 1 / length)
}

/** The eight corners of a box, as plain arrays. */
export function boxCorners(box: BoundingBoxLike): Vec3[] {
  const corners: Vec3[] = []
  for (const x of [box.min[0], box.max[0]]) {
    for (const y of [box.min[1], box.max[1]]) {
      for (const z of [box.min[2], box.max[2]]) {
        corners.push([x, y, z])
      }
    }
  }
  return corners
}

export type BoxMetrics = {
  center: Vec3
  size: Vec3
  /** Half the diagonal; the radius of the box's bounding sphere. */
  radius: number
}

/** Center, size and bounding-sphere radius, with non-finite input folded to numbers. */
export function boxMetrics(box: BoundingBoxLike): BoxMetrics {
  const min: Vec3 = [finite(box.min[0], 0), finite(box.min[1], 0), finite(box.min[2], 0)]
  const max: Vec3 = [finite(box.max[0], 0), finite(box.max[1], 0), finite(box.max[2], 0)]
  const size: Vec3 = [
    Math.max(0, max[0] - min[0]),
    Math.max(0, max[1] - min[1]),
    Math.max(0, max[2] - min[2])
  ]
  const center: Vec3 = [
    (min[0] + max[0]) / 2,
    (min[1] + max[1]) / 2,
    (min[2] + max[2]) / 2
  ]
  const radius = Math.max(MIN_RADIUS, lengthOf(scale(size, 0.5)))
  return { center, size, radius }
}

/**
 * Where to put a camera so a bounding box is fully visible, and how to size its frustum.
 * Handles zero-size and point boxes by framing a tiny sphere instead of producing NaNs.
 */
export function computeCameraFit(
  box: BoundingBoxLike,
  preset: CameraPreset,
  options: CameraFitOptions = {}
): CameraFit {
  const projection = options.projection === 'orthographic' ? 'orthographic' : 'perspective'
  const fovDeg = clamp(finite(options.fovDeg ?? DEFAULT_FOV_DEG, DEFAULT_FOV_DEG), 1, 179)
  const aspect = Math.max(1e-3, finite(options.aspect ?? DEFAULT_ASPECT, DEFAULT_ASPECT))
  const padding = clamp(finite(options.padding ?? DEFAULT_PADDING, DEFAULT_PADDING), 1, 10)

  const { center, size, radius } = boxMetrics(box)
  const direction = options.direction
    ? normalize(options.direction)
    : normalize(PRESET_DIRECTIONS[preset] ?? PRESET_DIRECTIONS.iso)
  const up = upFor(direction)

  const fovRad = (fovDeg * Math.PI) / 180
  // Fit the sphere in the narrower of the two view directions.
  const verticalHalfAngle = fovRad / 2
  const horizontalHalfAngle = Math.atan(Math.tan(verticalHalfAngle) * aspect)
  const halfAngle = Math.max(1e-4, Math.min(verticalHalfAngle, horizontalHalfAngle))
  const perspectiveDistance = (radius / Math.sin(halfAngle)) * padding

  // Orthographic: project the box onto the camera's right/up axes so the frame is tight.
  const right = normalize(cross(up, direction))
  const viewUp = normalize(cross(direction, right))
  let halfWidth = radius
  let halfHeight = radius
  for (const corner of boxCorners({ min: box.min, max: box.max })) {
    const offset = subtract(corner, center)
    halfWidth = Math.max(halfWidth, Math.abs(dot(offset, right)))
    halfHeight = Math.max(halfHeight, Math.abs(dot(offset, viewUp)))
  }
  halfWidth = Math.max(MIN_RADIUS, halfWidth) * padding
  halfHeight = Math.max(MIN_RADIUS, halfHeight) * padding
  // Grow whichever side the viewport leaves short, so the box is inside the frame both ways.
  let width = halfWidth * 2
  let height = halfHeight * 2
  if (width / height > aspect) {
    height = width / aspect
  } else {
    width = height * aspect
  }

  const distance =
    projection === 'perspective' ? perspectiveDistance : Math.max(radius * 2, radius + 1)
  const position = add(center, scale(direction, distance))
  const near = Math.max(radius * 0.01, distance * 1e-4, 1e-5)
  const far = Math.max(near * 100, distance + radius * 6, radius * 8 + 1)

  return {
    projection,
    preset,
    position,
    target: center,
    up,
    near,
    far,
    distance,
    radius,
    fovDeg,
    width,
    height
  }
}

/** Camera position and target keyed by preset for a box, in the given projection. */
export function fitForBox(
  box: BoundingBoxLike,
  preset: CameraPreset,
  options: CameraFitOptions = {}
): CameraFit {
  return computeCameraFit(box, preset, options)
}

/** True when every number in a fit is finite, used to guard the renderer against bad geometry. */
export function isFiniteFit(fit: CameraFit): boolean {
  const values = [
    ...fit.position,
    ...fit.target,
    ...fit.up,
    fit.near,
    fit.far,
    fit.distance,
    fit.radius,
    fit.fovDeg,
    fit.width,
    fit.height
  ]
  return values.every((value) => Number.isFinite(value))
}

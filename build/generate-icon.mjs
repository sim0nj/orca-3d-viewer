/**
 * Draws the plugin icon: a crisp isometric cube on a rounded dark tile.
 *
 * Pure Node (no image library, no canvas): the pixels are sampled analytically and written as a
 * 256x256 RGBA PNG with `zlib`. Run it directly, or let `build.mjs` call it when the icon is
 * missing or older than this file.
 */

import { deflateSync } from 'node:zlib'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const ICON_SIZE = 256

const CRC_TABLE = new Uint32Array(256)
for (let index = 0; index < 256; index += 1) {
  let value = index
  for (let bit = 0; bit < 8; bit += 1) {
    value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1
  }
  CRC_TABLE[index] = value >>> 0
}

function crc32(bytes) {
  let crc = 0xffffffff
  for (const byte of bytes) {
    crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8)
  }
  return (crc ^ 0xffffffff) >>> 0
}

function chunk(type, data) {
  const length = Buffer.alloc(4)
  length.writeUInt32BE(data.length, 0)
  const typeBytes = Buffer.from(type, 'latin1')
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(Buffer.concat([typeBytes, data])), 0)
  return Buffer.concat([length, typeBytes, data, crc])
}

/** Encodes RGBA bytes (row-major, 4 per pixel) as a PNG. */
export function encodePng(width, height, rgba) {
  const stride = width * 4
  const raw = Buffer.alloc((stride + 1) * height)
  for (let y = 0; y < height; y += 1) {
    raw[y * (stride + 1)] = 0 // filter: none
    for (let x = 0; x < stride; x += 1) {
      raw[y * (stride + 1) + 1 + x] = rgba[y * stride + x]
    }
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width, 0)
  header.writeUInt32BE(height, 4)
  header[8] = 8 // bit depth
  header[9] = 6 // colour type: RGBA
  header[10] = 0 // deflate
  header[11] = 0 // adaptive filtering
  header[12] = 0 // no interlace
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0))
  ])
}

// ---------------------------------------------------------------- geometry

const TILE = { x0: 6, y0: 6, x1: 250, y1: 250, radius: 54 }
const TILE_TOP = [19, 28, 48]
const TILE_BOTTOM = [9, 14, 26]

const TOP = [128, 56]
const RIGHT = [198, 91]
const BOTTOM = [128, 126]
const LEFT = [58, 91]
const SIDE = 74
const RIGHT_LOW = [198, 91 + SIDE]
const BOTTOM_LOW = [128, 126 + SIDE]
const LEFT_LOW = [58, 91 + SIDE]

const FACES = [
  { points: [TOP, RIGHT, BOTTOM, LEFT], color: [125, 211, 252] }, // top
  { points: [LEFT, BOTTOM, BOTTOM_LOW, LEFT_LOW], color: [56, 189, 248] }, // left
  { points: [RIGHT, BOTTOM, BOTTOM_LOW, RIGHT_LOW], color: [2, 132, 199] } // right
]
const EDGE_COLOR = [224, 242, 254]
const EDGE_WIDTH = 2.1

function insidePolygon(x, y, points) {
  let inside = false
  for (let index = 0, previous = points.length - 1; index < points.length; previous = index, index += 1) {
    const [xi, yi] = points[index]
    const [xj, yj] = points[previous]
    const crosses = yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi
    if (crosses) {
      inside = !inside
    }
  }
  return inside
}

function distanceToSegment(x, y, a, b) {
  const dx = b[0] - a[0]
  const dy = b[1] - a[1]
  const lengthSquared = dx * dx + dy * dy
  const t = lengthSquared === 0 ? 0 : Math.max(0, Math.min(1, ((x - a[0]) * dx + (y - a[1]) * dy) / lengthSquared))
  const px = a[0] + t * dx
  const py = a[1] + t * dy
  return Math.hypot(x - px, y - py)
}

function distanceToOutline(x, y, points) {
  let distance = Infinity
  for (let index = 0; index < points.length; index += 1) {
    const a = points[index]
    const b = points[(index + 1) % points.length]
    distance = Math.min(distance, distanceToSegment(x, y, a, b))
  }
  return distance
}

function insideRoundedTile(x, y) {
  const { x0, y0, x1, y1, radius } = TILE
  if (x < x0 || x > x1 || y < y0 || y > y1) {
    return false
  }
  const cx = Math.min(Math.max(x, x0 + radius), x1 - radius)
  const cy = Math.min(Math.max(y, y0 + radius), y1 - radius)
  if (x === cx || y === cy) {
    return true
  }
  return Math.hypot(x - cx, y - cy) <= radius
}

function tileColor(y) {
  const t = Math.min(1, Math.max(0, (y - TILE.y0) / (TILE.y1 - TILE.y0)))
  return [
    Math.round(TILE_TOP[0] + (TILE_BOTTOM[0] - TILE_TOP[0]) * t),
    Math.round(TILE_TOP[1] + (TILE_BOTTOM[1] - TILE_TOP[1]) * t),
    Math.round(TILE_TOP[2] + (TILE_BOTTOM[2] - TILE_TOP[2]) * t)
  ]
}

function mix(base, over, amount) {
  return [
    base[0] + (over[0] - base[0]) * amount,
    base[1] + (over[1] - base[1]) * amount,
    base[2] + (over[2] - base[2]) * amount
  ]
}

/** RGBA pixels of the icon, 4x4 supersampled for clean edges. */
export function renderIcon(size = ICON_SIZE) {
  const scale = size / 256
  const samples = 4
  const rgba = new Uint8Array(size * size * 4)

  for (let pixelY = 0; pixelY < size; pixelY += 1) {
    for (let pixelX = 0; pixelX < size; pixelX += 1) {
      let r = 0
      let g = 0
      let b = 0
      let covered = 0
      for (let sy = 0; sy < samples; sy += 1) {
        for (let sx = 0; sx < samples; sx += 1) {
          const x = (pixelX + (sx + 0.5) / samples) / scale
          const y = (pixelY + (sy + 0.5) / samples) / scale
          if (!insideRoundedTile(x, y)) {
            continue
          }
          covered += 1
          let color = tileColor(y)
          for (const face of FACES) {
            if (!insidePolygon(x, y, face.points)) {
              continue
            }
            color = face.color
            const edge = distanceToOutline(x, y, face.points)
            if (edge < EDGE_WIDTH) {
              color = mix(color, EDGE_COLOR, Math.min(0.85, (EDGE_WIDTH - edge) / EDGE_WIDTH))
            }
            break
          }
          r += color[0]
          g += color[1]
          b += color[2]
        }
      }
      const offset = (pixelY * size + pixelX) * 4
      if (covered === 0) {
        rgba[offset] = 0
        rgba[offset + 1] = 0
        rgba[offset + 2] = 0
        rgba[offset + 3] = 0
        continue
      }
      rgba[offset] = Math.round(r / covered)
      rgba[offset + 1] = Math.round(g / covered)
      rgba[offset + 2] = Math.round(b / covered)
      rgba[offset + 3] = Math.round((covered / (samples * samples)) * 255)
    }
  }
  return rgba
}

export function generateIcon(pngPath, size = ICON_SIZE) {
  const rgba = renderIcon(size)
  const png = encodePng(size, size, rgba)
  mkdirSync(dirname(pngPath), { recursive: true })
  writeFileSync(pngPath, png)
  return { path: pngPath, bytes: png.length }
}

const invokedPath = process.argv[1] ? resolve(process.argv[1]) : ''
if (invokedPath === fileURLToPath(import.meta.url)) {
  const target = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'images', 'icon.png')
  const result = generateIcon(target)
  console.log(`icon written: ${result.path} (${result.bytes} bytes)`)
}

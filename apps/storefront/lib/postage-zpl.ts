import "server-only"
import { createCanvas, loadImage } from "@napi-rs/canvas"

/**
 * Turns a carrier's 4x6 postage label image into ZPL for the Zebra.
 *
 * EasyPost's labels are PNGs drawn at 300 dpi, the ZD421C's own resolution,
 * so each label pixel becomes exactly one printer dot and the label prints at
 * its true size with the barcode untouched. Sent as one bitmap, so nothing
 * depends on the printer's fonts or on a 203 dpi ZPL layout.
 */

// 4x6 at 300 dpi — the same sheet lib/print.ts draws packing labels on.
export const POSTAGE_WIDTH_DOTS = 1200
export const POSTAGE_HEIGHT_DOTS = 1800
const BYTES_PER_ROW = POSTAGE_WIDTH_DOTS / 8

// A 4x6 label is 2:3. Anything far off that is a different label size, which
// would print stretched or clipped, so it is refused instead.
const ASPECT_TOLERANCE = 0.02
// Darker than this prints black. Mid-grey keeps thin text strokes solid.
const BLACK_BELOW = 160
// A label image is tens of KB; refuse anything absurd before decoding it.
const MAX_IMAGE_BYTES = 5 * 1024 * 1024

/** Draws the label as a 1200x1800 greyscale bitmap, 0 = black, upright. */
async function rasterize(image: Uint8Array): Promise<Uint8Array> {
  const img = await loadImage(Buffer.from(image))
  // Some carriers lay the label out landscape; the Zebra feeds portrait.
  const landscape = img.width > img.height
  const w = landscape ? img.height : img.width
  const h = landscape ? img.width : img.height
  if (Math.abs(w / h - POSTAGE_WIDTH_DOTS / POSTAGE_HEIGHT_DOTS) > ASPECT_TOLERANCE) {
    throw new Error(`label is not 4x6 (${img.width}x${img.height} px)`)
  }
  if (w !== POSTAGE_WIDTH_DOTS) {
    // Still printable, but resampled; worth knowing if a carrier sends these.
    console.warn(`[postage] label is ${img.width}x${img.height}, not 300 dpi; scaling to fit`)
  }

  const canvas = createCanvas(POSTAGE_WIDTH_DOTS, POSTAGE_HEIGHT_DOTS)
  const ctx = canvas.getContext("2d")
  ctx.fillStyle = "#ffffff"
  ctx.fillRect(0, 0, POSTAGE_WIDTH_DOTS, POSTAGE_HEIGHT_DOTS)
  // Hard edges: a smoothed bar edge turns grey and thresholds unevenly.
  ctx.imageSmoothingEnabled = false
  if (landscape) {
    ctx.translate(POSTAGE_WIDTH_DOTS, 0)
    ctx.rotate(Math.PI / 2)
    ctx.drawImage(img, 0, 0, POSTAGE_HEIGHT_DOTS, POSTAGE_WIDTH_DOTS)
  } else {
    ctx.drawImage(img, 0, 0, POSTAGE_WIDTH_DOTS, POSTAGE_HEIGHT_DOTS)
  }

  const rgba = ctx.getImageData(0, 0, POSTAGE_WIDTH_DOTS, POSTAGE_HEIGHT_DOTS).data
  const grey = new Uint8Array(POSTAGE_WIDTH_DOTS * POSTAGE_HEIGHT_DOTS)
  for (let i = 0, p = 0; p < grey.length; i += 4, p += 1) {
    // Rec. 601 luma, over white where the image is transparent.
    const a = rgba[i + 3]! / 255
    const luma = (rgba[i]! * 299 + rgba[i + 1]! * 587 + rgba[i + 2]! * 114) / 1000
    grey[p] = luma * a + 255 * (1 - a)
  }
  return grey
}

/** Packs a row of greyscale pixels into ^GF hex: one bit per dot, 1 = black. */
function rowHex(grey: Uint8Array, y: number): string {
  let hex = ""
  const base = y * POSTAGE_WIDTH_DOTS
  for (let b = 0; b < BYTES_PER_ROW; b += 1) {
    let byte = 0
    for (let bit = 0; bit < 8; bit += 1) {
      if (grey[base + b * 8 + bit]! < BLACK_BELOW) byte |= 0x80 >> bit
    }
    hex += byte.toString(16).toUpperCase().padStart(2, "0")
  }
  return hex
}

/**
 * Zebra's ASCII run-length code for a repeat count: G–Y are 1–19, g–z are
 * 20–400 in steps of 20, and they add together.
 */
function repeatCode(count: number): string {
  let out = ""
  let left = count
  while (left >= 400) {
    out += "z"
    left -= 400
  }
  if (left >= 20) {
    out += String.fromCharCode("g".charCodeAt(0) + Math.floor(left / 20) - 1)
    left %= 20
  }
  if (left > 0) out += String.fromCharCode("G".charCodeAt(0) + left - 1)
  return out
}

/**
 * Compresses one row with Zebra's ASCII scheme: `:` repeats the row above, `,`
 * fills the rest with white, `!` with black, and runs of a hex digit get a
 * repeat count. A 4x6 bitmap shrinks from 540 KB of hex to a few tens of KB.
 */
export function compressRow(hex: string, previous: string | null): string {
  if (hex === previous) return ":"

  let end = hex.length
  let tail = ""
  if (/^0+$/.test(hex.slice(-2))) {
    while (end > 0 && hex[end - 1] === "0") end -= 1
    tail = ","
  } else if (/^F+$/.test(hex.slice(-2))) {
    while (end > 0 && hex[end - 1] === "F") end -= 1
    tail = "!"
  }

  let out = ""
  let i = 0
  while (i < end) {
    const ch = hex[i]!
    let run = 1
    while (i + run < end && hex[i + run] === ch) run += 1
    out += run > 1 ? repeatCode(run) + ch : ch
    i += run
  }
  return out + tail
}

/** The ZPL for a bitmap: one ^GF graphic filling the 4x6 label. */
export function bitmapToZpl(grey: Uint8Array): string {
  const total = BYTES_PER_ROW * POSTAGE_HEIGHT_DOTS
  const rows: string[] = []
  let previous: string | null = null
  for (let y = 0; y < POSTAGE_HEIGHT_DOTS; y += 1) {
    const hex = rowHex(grey, y)
    rows.push(compressRow(hex, previous))
    previous = hex
  }
  return [
    "^XA",
    `^PW${POSTAGE_WIDTH_DOTS}`,
    `^LL${POSTAGE_HEIGHT_DOTS}`,
    "^LH0,0",
    `^FO0,0^GFA,${total},${total},${BYTES_PER_ROW},${rows.join("")}^FS`,
    // One copy, always: a second postage label is a second chance to post a
    // parcel on a label that has already been used.
    "^PQ1,0,0,N",
    "^XZ",
  ].join("\n")
}

/** A carrier's 4x6 label image (PNG), as ZPL for a 300 dpi Zebra. */
export async function postageImageToZpl(image: Uint8Array): Promise<string> {
  if (image.byteLength === 0 || image.byteLength > MAX_IMAGE_BYTES) {
    throw new Error("label image is empty or too large")
  }
  return bitmapToZpl(await rasterize(image))
}

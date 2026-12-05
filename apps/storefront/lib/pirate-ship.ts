import "server-only"

/**
 * Spreadsheet round-trip with Pirate Ship, which has no API for custom stores.
 * Out: paid orders as an address sheet Pirate Ship imports to buy labels.
 * Back: Pirate Ship's shipment export, read for each order's tracking number.
 *
 * Pirate Ship lets the owner map any column on upload and remembers the
 * mapping by header, so the headers below only need to stay stable, and the
 * import side finds its columns by name rather than position.
 */

export type ExportOrder = {
  order_code: string
  email: string
  shipping_address: Record<string, unknown> | null
}

export type TrackingRow = { orderCode: string; trackingNumber: string; carrier: Carrier }

export const CARRIERS = ["usps", "ups", "fedex", "dhl"] as const
export type Carrier = (typeof CARRIERS)[number]

const ORDER_CODE = /\bMW-[A-Z0-9]{6}\b/i
const TRACKING = /^[A-Z0-9]{8,40}$/

const EXPORT_HEADERS = [
  "Order ID",
  "Name",
  "Company",
  "Address",
  "Address Line 2",
  "City",
  "State",
  "Zipcode",
  "Country",
  "Email",
  "Phone",
  "Rubber Stamp 1",
]

/**
 * Customer-typed text can open in Excel before it reaches Pirate Ship, so a
 * leading =, +, -, or @ is stripped rather than left to run as a formula.
 */
function safeCell(value: unknown): string {
  const text = typeof value === "string" ? value : value == null ? "" : String(value)
  const clean = text.replace(/[\r\n]+/g, " ").replace(/^[=+\-@\t]+/, "").trim()
  return /[",]/.test(clean) ? `"${clean.replace(/"/g, '""')}"` : clean
}

export function buildPirateShipCsv(orders: ExportOrder[]): string {
  const lines = [EXPORT_HEADERS.join(",")]
  for (const order of orders) {
    const a = order.shipping_address ?? {}
    const name = [a.first_name, a.last_name].filter(Boolean).join(" ")
    lines.push(
      [
        order.order_code,
        name,
        a.company,
        a.address_1,
        a.address_2,
        a.city,
        a.province,
        a.postal_code,
        a.country_code ?? "US",
        order.email,
        a.phone,
        // Printed on the label, so the packer can match box to order. The
        // order code only: what's inside never goes on the outside of a box.
        order.order_code,
      ]
        .map(safeCell)
        .join(",")
    )
  }
  return lines.join("\r\n") + "\r\n"
}

/** RFC 4180: quoted fields, doubled quotes, and newlines inside quotes. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = []
  let row: string[] = []
  let field = ""
  let quoted = false
  const src = text.replace(/^﻿/, "")

  for (let i = 0; i < src.length; i++) {
    const ch = src[i]
    if (quoted) {
      if (ch === '"' && src[i + 1] === '"') {
        field += '"'
        i++
      } else if (ch === '"') {
        quoted = false
      } else {
        field += ch
      }
    } else if (ch === '"') {
      quoted = true
    } else if (ch === ",") {
      row.push(field)
      field = ""
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && src[i + 1] === "\n") i++
      row.push(field)
      rows.push(row)
      row = []
      field = ""
    } else {
      field += ch
    }
  }
  if (field !== "" || row.length > 0) {
    row.push(field)
    rows.push(row)
  }
  return rows.filter((r) => r.some((cell) => cell.trim() !== ""))
}

function carrierFrom(value: string, trackingNumber: string): Carrier {
  const v = value.toLowerCase()
  if (v.includes("usps")) return "usps"
  if (v.includes("ups")) return "ups"
  if (v.includes("fedex")) return "fedex"
  if (v.includes("dhl")) return "dhl"
  // Pirate Ship only sells USPS and UPS, and every UPS number starts with 1Z.
  return /^1Z/i.test(trackingNumber) ? "ups" : "usps"
}

/**
 * Reads tracking numbers out of a Pirate Ship export. Rows are matched to
 * orders by the Order ID column, or by an order code anywhere in the row (the
 * Rubber Stamp) when that column was not mapped. Voided and refunded labels
 * are skipped: their tracking numbers will never move.
 */
export function readTrackingRows(rows: string[][]): { rows: TrackingRow[]; error?: string } {
  if (rows.length < 2) return { rows: [], error: "The file has no shipments in it." }

  const headers = (rows[0] ?? []).map((h) => h.trim().toLowerCase())
  const find = (test: RegExp) => headers.findIndex((h) => test.test(h))
  const trackingCol = find(/^tracking( number| no\.?| #)?$/)
  const orderCol = find(/^order( id| number| no\.?| #)?$/)
  const carrierCol = find(/^carrier$/)
  const statusCol = find(/^(status|label status)$/)

  if (trackingCol === -1) {
    return {
      rows: [],
      error: "No “Tracking Number” column found. Export your shipments from Pirate Ship and upload that file.",
    }
  }

  const out: TrackingRow[] = []
  for (const row of rows.slice(1)) {
    if (statusCol !== -1 && /void|refund|cancel/i.test(row[statusCol] ?? "")) continue

    const trackingNumber = (row[trackingCol] ?? "").replace(/\s+/g, "").toUpperCase()
    if (!TRACKING.test(trackingNumber)) continue

    const fromColumn = orderCol !== -1 ? (row[orderCol] ?? "").match(ORDER_CODE)?.[0] : undefined
    const orderCode = fromColumn ?? row.join(" ").match(ORDER_CODE)?.[0]
    if (!orderCode) continue

    out.push({
      orderCode: orderCode.toUpperCase(),
      trackingNumber,
      carrier: carrierFrom(carrierCol !== -1 ? (row[carrierCol] ?? "") : "", trackingNumber),
    })
  }
  return { rows: out }
}

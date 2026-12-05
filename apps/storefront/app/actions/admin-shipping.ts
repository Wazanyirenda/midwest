"use server"

import { revalidatePath } from "next/cache"
import { supabaseAdmin as supabase } from "@/lib/supabase/admin"
import { requireAdmin, requireStaff } from "@/lib/admin"
import { sendOrderStatusEmail } from "@/lib/email"
import { buildPirateShipCsv, parseCsv, readTrackingRows, type ExportOrder } from "@/lib/pirate-ship"

const MAX_FILE_BYTES = 2 * 1024 * 1024
const MAX_ROWS = 2000

type ExportResult = { error?: string; csv?: string; filename?: string; count?: number }

/**
 * Paid orders that still need a label, as a sheet Pirate Ship imports. Staff,
 * not admin: it is the same addresses the orders page already shows them
 * (AGENTS.md §3), and nothing changes. Orders with an open cancellation
 * request are left out until that is decided.
 */
export async function exportPirateShipCsv(): Promise<ExportResult> {
  await requireStaff()

  const { data, error } = await supabase
    .from("orders")
    .select("order_code,email,shipping_address")
    .eq("status", "paid")
    .is("tracking_number", null)
    .is("cancellation_requested_at", null)
    .is("archived_at", null)
    .order("created_at", { ascending: true })
    .limit(500)
  if (error) {
    console.error("[pirate-ship] export failed:", error.message)
    return { error: "Could not load orders." }
  }

  const orders = (data ?? []) as ExportOrder[]
  if (orders.length === 0) return { error: "No paid orders are waiting for a label." }

  const date = new Date().toISOString().slice(0, 10)
  return { csv: buildPirateShipCsv(orders), filename: `pirate-ship-${date}.csv`, count: orders.length }
}

export type ImportResult = {
  error?: string
  shipped?: string[]
  skipped?: Array<{ orderCode: string; reason: string }>
}

/**
 * Reads Pirate Ship's shipment export and, for each paid order in it, saves
 * the tracking number, marks it shipped, and sends the customer their shipping
 * email — tracking first, so the email always carries it. Admin only, like
 * changing an order's status by hand.
 *
 * Never overwrites: an order that is already shipped, unpaid, or waiting on a
 * cancellation decision is reported and left alone, so uploading the same file
 * twice is harmless.
 */
export async function importPirateShipTracking(formData: FormData): Promise<ImportResult> {
  await requireAdmin()

  const file = formData.get("file")
  if (!(file instanceof File) || file.size === 0) return { error: "Choose a file to upload." }
  if (file.size > MAX_FILE_BYTES) return { error: "That file is too large (2 MB max)." }
  if (!/\.csv$/i.test(file.name)) {
    return { error: "Upload a .csv file. In Pirate Ship, set Settings → Spreadsheet export file type to CSV." }
  }

  const rows = parseCsv(await file.text())
  if (rows.length > MAX_ROWS + 1) return { error: `Too many rows (${MAX_ROWS} max per upload).` }

  const parsed = readTrackingRows(rows)
  if (parsed.error) return { error: parsed.error }
  if (parsed.rows.length === 0) {
    return { error: "No order codes (MW-XXXXXX) with tracking numbers were found in that file." }
  }

  // One tracking number per order: a second label for the same order is
  // reported rather than guessed between.
  const byCode = new Map<string, (typeof parsed.rows)[number]>()
  const skipped: NonNullable<ImportResult["skipped"]> = []
  for (const row of parsed.rows) {
    const seen = byCode.get(row.orderCode)
    if (!seen) byCode.set(row.orderCode, row)
    else if (seen.trackingNumber !== row.trackingNumber) {
      skipped.push({ orderCode: row.orderCode, reason: `More than one label (kept ${seen.trackingNumber})` })
    }
  }

  const { data, error } = await supabase
    .from("orders")
    .select("id,order_code,email,status,tracking_number,cancellation_requested_at")
    .in("order_code", [...byCode.keys()])
  if (error) {
    console.error("[pirate-ship] import lookup failed:", error.message)
    return { error: "Could not load orders." }
  }
  const orders = new Map((data ?? []).map((o) => [o.order_code as string, o]))

  const shipped: string[] = []
  for (const [code, row] of byCode) {
    const order = orders.get(code)
    if (!order) {
      skipped.push({ orderCode: code, reason: "No order with this code" })
      continue
    }
    if (order.status === "shipped" || order.status === "delivered") {
      skipped.push({
        orderCode: code,
        reason:
          order.tracking_number === row.trackingNumber
            ? "Already shipped"
            : `Already shipped with tracking ${order.tracking_number ?? "none"}`,
      })
      continue
    }
    if (order.status !== "paid") {
      skipped.push({ orderCode: code, reason: `Order is ${order.status}, not paid` })
      continue
    }
    if (order.cancellation_requested_at) {
      skipped.push({ orderCode: code, reason: "Customer asked to cancel; decide that first" })
      continue
    }

    // Scoped to 'paid' so a status change made meanwhile is never overwritten.
    const { data: updated, error: updateError } = await supabase
      .from("orders")
      .update({
        tracking_number: row.trackingNumber,
        tracking_carrier: row.carrier,
        status: "shipped",
        updated_at: new Date().toISOString(),
      })
      .eq("id", order.id)
      .eq("status", "paid")
      .select("id")
    if (updateError || !updated?.length) {
      if (updateError) console.error(`[pirate-ship] update ${code} failed:`, updateError.message)
      skipped.push({ orderCode: code, reason: "Could not update; try again" })
      continue
    }

    // Awaited one at a time: a batch sent in parallel can trip the mail
    // provider's rate limit, and an email failure never undoes the shipment.
    await sendOrderStatusEmail({
      id: order.id,
      order_code: code,
      email: order.email,
      status: "shipped",
      tracking_number: row.trackingNumber,
      tracking_carrier: row.carrier,
    }).catch((e) => console.error(`[pirate-ship] shipping email for ${code} failed:`, e))
    shipped.push(code)
  }

  if (shipped.length > 0) {
    revalidatePath("/admin/orders")
    revalidatePath("/admin")
    revalidatePath("/account", "layout")
  }
  return { shipped, skipped }
}

"use server"

import { revalidatePath } from "next/cache"
import { z } from "zod"
import { supabaseAdmin as supabase } from "@/lib/supabase/admin"
import { requireAdmin, requireStaff } from "@/lib/admin"
import { getSiteSettings } from "@/lib/settings"
import { sendOrderStatusEmail } from "@/lib/email"
import {
  buyLabel,
  labelUrl,
  missingShipFrom,
  quoteLabel,
  refundLabel,
  shipmentRate,
  shippoConfigured,
  ShippoError,
  type LabelRate,
} from "@/lib/shippo"

// A purchase still marked in progress after this long is treated as abandoned
// (a crash or timeout mid-buy), so the order isn't locked forever.
const PURCHASE_LOCK_MS = 2 * 60 * 1000

const orderIdSchema = z.string().uuid()
const rateIdSchema = z.string().regex(/^[a-f0-9]{32}$/)
const parcelSchema = z.object({
  lengthIn: z.number().min(0.1).max(108),
  widthIn: z.number().min(0.1).max(108),
  heightIn: z.number().min(0.1).max(108),
  weightOz: z.number().min(0.1).max(1120),
})

type LabelOrder = {
  id: string
  order_code: string
  email: string
  status: string
  shipping_address: Record<string, unknown> | null
  tracking_number: string | null
  cancellation_requested_at: string | null
  archived_at: string | null
  shippo_shipment_id: string | null
  shippo_transaction_id: string | null
}

const LABEL_ORDER_FIELDS =
  "id,order_code,email,status,shipping_address,tracking_number,cancellation_requested_at," +
  "archived_at,shippo_shipment_id,shippo_transaction_id"

async function loadOrder(orderId: string): Promise<LabelOrder | null> {
  const { data, error } = await supabase.from("orders").select(LABEL_ORDER_FIELDS).eq("id", orderId).maybeSingle()
  if (error) {
    console.error("[shippo] order lookup failed:", error.message)
    return null
  }
  return data as unknown as LabelOrder | null
}

/** Why this order can't get a label right now, or null if it can. */
function blocked(order: LabelOrder): string | null {
  if (order.status !== "paid") return `Order is ${order.status}, not paid.`
  if (order.cancellation_requested_at) return "The customer asked to cancel. Decide that first."
  if (order.archived_at) return "Order is archived."
  if (order.tracking_number || order.shippo_transaction_id) return "Order already has a label."
  if (!order.shipping_address) return "Order has no shipping address."
  return null
}

async function ready(): Promise<string | null> {
  const settings = await getSiteSettings()
  if (!settings.shippoLabelsEnabled) return "Shippo labels are turned off in Settings."
  if (!shippoConfigured()) return "Shippo isn't connected yet (SHIPPO_API_KEY is not set)."
  const missing = missingShipFrom(settings)
  if (missing.length) return `Set the ship-from ${missing.join(", ")} in Settings first.`
  return null
}

function failure(scope: string, e: unknown): string {
  console.error(`[shippo] ${scope} failed:`, e instanceof Error ? e.message : e)
  return e instanceof ShippoError && e.status === 401
    ? "Shippo rejected the API key. Check SHIPPO_API_KEY."
    : "Shippo didn't respond. Try again in a moment."
}

export type QuoteResult = { error?: string; rates?: LabelRate[]; notes?: string[] }

/**
 * Prices a label for one order. Staff: nothing is bought, and it is the same
 * address the orders page already shows them. The shipment is saved against
 * the order so the buy step can only use one of these rates.
 */
export async function quoteShippoLabel(orderId: string, parcel: unknown): Promise<QuoteResult> {
  await requireStaff()

  if (!orderIdSchema.safeParse(orderId).success) return { error: "Unknown order." }
  const box = parcelSchema.safeParse(parcel)
  if (!box.success) return { error: "Enter the box size in inches and the weight in ounces." }

  const notReady = await ready()
  if (notReady) return { error: notReady }

  const order = await loadOrder(orderId)
  if (!order) return { error: "Order not found." }
  const reason = blocked(order)
  if (reason) return { error: reason }

  const settings = await getSiteSettings()
  let quote: Awaited<ReturnType<typeof quoteLabel>>
  try {
    quote = await quoteLabel({
      orderCode: order.order_code,
      address: order.shipping_address,
      parcel: box.data,
      settings,
    })
  } catch (e) {
    return { error: failure("quote", e) }
  }

  if (!quote.shipmentId) return { error: "Shippo didn't return a shipment. Try again." }
  // Scoped to 'paid' with no label, so a quote can't attach to an order that
  // moved on while Shippo was answering.
  const { error } = await supabase
    .from("orders")
    .update({ shippo_shipment_id: quote.shipmentId })
    .eq("id", order.id)
    .eq("status", "paid")
    .is("shippo_transaction_id", null)
  if (error) {
    console.error("[shippo] saving shipment failed:", error.message)
    return { error: "Could not save the quote. Try again." }
  }

  if (quote.rates.length === 0) {
    return {
      error: "No rates came back for this address and box.",
      notes: quote.messages.map((m) => m.text),
    }
  }
  return { rates: quote.rates, notes: quote.messages.map((m) => m.text) }
}

export type BuyResult = { error?: string; notes?: string[]; trackingNumber?: string }

/**
 * Buys the label for one of the order's quoted rates, saves the tracking
 * number, marks the order shipped and emails the customer — the same end
 * state as the Pirate Ship import. Admin only: this spends money.
 */
export async function buyShippoLabel(orderId: string, rateId: string): Promise<BuyResult> {
  await requireAdmin()

  if (!orderIdSchema.safeParse(orderId).success) return { error: "Unknown order." }
  if (!rateIdSchema.safeParse(rateId).success) return { error: "Pick a rate first." }

  const notReady = await ready()
  if (notReady) return { error: notReady }

  const order = await loadOrder(orderId)
  if (!order) return { error: "Order not found." }
  const reason = blocked(order)
  if (reason) return { error: reason }
  if (!order.shippo_shipment_id) return { error: "Get rates for this order first." }

  // Claim the order before spending anything. Two clicks, or two admins, can
  // only ever get one claim, so only one label is bought.
  const staleBefore = new Date(Date.now() - PURCHASE_LOCK_MS).toISOString()
  const { data: claimed, error: claimError } = await supabase
    .from("orders")
    .update({ label_purchase_started_at: new Date().toISOString() })
    .eq("id", order.id)
    .eq("status", "paid")
    .eq("shippo_shipment_id", order.shippo_shipment_id)
    .is("shippo_transaction_id", null)
    .is("tracking_number", null)
    .is("cancellation_requested_at", null)
    .or(`label_purchase_started_at.is.null,label_purchase_started_at.lt.${staleBefore}`)
    .select("id")
  if (claimError) {
    console.error("[shippo] purchase claim failed:", claimError.message)
    return { error: "Could not start the purchase. Try again." }
  }
  if (!claimed?.length) {
    return { error: "A label is already being bought for this order, or the order just changed. Reload the page." }
  }

  const release = () =>
    supabase.from("orders").update({ label_purchase_started_at: null }).eq("id", order.id)

  let rate: LabelRate | null
  try {
    rate = await shipmentRate(order.shippo_shipment_id, rateId)
  } catch (e) {
    await release()
    return { error: failure("rate check", e) }
  }
  if (!rate) {
    await release()
    return { error: "That rate isn't from this order's latest quote. Get rates again." }
  }

  const settings = await getSiteSettings()
  let bought: Awaited<ReturnType<typeof buyLabel>>
  try {
    bought = await buyLabel({ rateId: rate.id, orderCode: order.order_code, format: settings.shippoLabelFormat })
  } catch (e) {
    // The lock is kept: if the request timed out, Shippo may still have bought
    // the label, and a retry in the next two minutes would buy a second one.
    console.error("[shippo] purchase failed:", e instanceof Error ? e.message : e)
    return {
      error:
        "Shippo didn't confirm the purchase. Check the Shippo dashboard for a label on this order before trying again (you can retry in 2 minutes).",
    }
  }
  if (!bought.ok) {
    await release()
    return { error: "The carrier refused the label.", notes: bought.messages.map((m) => m.text) }
  }

  // Scoped to the claim, so nothing that changed the order meanwhile is overwritten.
  const { data: saved, error: saveError } = await supabase
    .from("orders")
    .update({
      tracking_number: bought.trackingNumber,
      tracking_carrier: rate.carrier,
      shippo_transaction_id: bought.transactionId,
      label_service: `${rate.provider} ${rate.service}`.slice(0, 120),
      label_cost_cents: rate.amountCents,
      label_purchase_started_at: null,
      status: "shipped",
      updated_at: new Date().toISOString(),
    })
    .eq("id", order.id)
    .eq("status", "paid")
    .is("shippo_transaction_id", null)
    .select("id")
  if (saveError || !saved?.length) {
    // Paid for, but not saved against the order: void it rather than leave a
    // label nobody can find. Logged with the ids needed to sort it out by hand.
    console.error(
      `[shippo] label ${bought.transactionId} for ${order.order_code} bought but not saved:`,
      saveError?.message ?? "order changed during purchase"
    )
    const refund = await refundLabel(bought.transactionId).catch(() => "ERROR" as const)
    await release()
    return {
      error:
        refund === "ERROR"
          ? `The label was bought but couldn't be saved, and voiding it failed. Void tracking ${bought.trackingNumber} in the Shippo dashboard.`
          : "The order changed while the label was being bought, so the label was voided. Reload and check the order.",
    }
  }

  await sendOrderStatusEmail({
    id: order.id,
    order_code: order.order_code,
    email: order.email,
    status: "shipped",
    tracking_number: bought.trackingNumber,
    tracking_carrier: rate.carrier,
  }).catch((e) => console.error(`[shippo] shipping email for ${order.order_code} failed:`, e))

  revalidatePath("/admin/orders")
  revalidatePath("/admin")
  revalidatePath("/account", "layout")
  return { trackingNumber: bought.trackingNumber }
}

export type LabelLinkResult = { error?: string; url?: string }

/** A fresh, short-lived link to the order's label file, for printing. */
export async function shippoLabelLink(orderId: string): Promise<LabelLinkResult> {
  await requireStaff()
  if (!orderIdSchema.safeParse(orderId).success) return { error: "Unknown order." }

  const order = await loadOrder(orderId)
  if (!order?.shippo_transaction_id) return { error: "This order has no Shippo label." }
  try {
    const url = await labelUrl(order.shippo_transaction_id)
    return url ? { url } : { error: "Shippo has no label file for this order." }
  } catch (e) {
    return { error: failure("label link", e) }
  }
}

export type VoidResult = { error?: string; pending?: boolean }

/**
 * Voids an unused label and puts the order back to paid, so a new label can
 * be bought. Admin only, like buying. A label the carrier has already scanned
 * can't be refunded, and Shippo says so.
 */
export async function voidShippoLabel(orderId: string): Promise<VoidResult> {
  await requireAdmin()
  if (!orderIdSchema.safeParse(orderId).success) return { error: "Unknown order." }
  if (!shippoConfigured()) return { error: "Shippo isn't connected (SHIPPO_API_KEY is not set)." }

  const order = await loadOrder(orderId)
  if (!order?.shippo_transaction_id) return { error: "This order has no Shippo label." }
  if (order.status !== "shipped") return { error: `Order is ${order.status}; only a shipped order's label can be voided.` }

  let status: Awaited<ReturnType<typeof refundLabel>>
  try {
    status = await refundLabel(order.shippo_transaction_id)
  } catch (e) {
    return { error: failure("void", e) }
  }
  if (status === "ERROR") {
    return { error: "Shippo refused to void this label. It has probably been scanned by the carrier already." }
  }
  // The order forgets the label below, so this line is what ties a refund that
  // Shippo later rejects back to its order.
  console.warn(`[shippo] voiding label ${order.shippo_transaction_id} for ${order.order_code}: ${status}`)

  const { error } = await supabase
    .from("orders")
    .update({
      status: "paid",
      tracking_number: null,
      tracking_carrier: null,
      shippo_transaction_id: null,
      shippo_shipment_id: null,
      label_service: null,
      label_cost_cents: null,
      updated_at: new Date().toISOString(),
    })
    .eq("id", order.id)
    .eq("status", "shipped")
    .eq("shippo_transaction_id", order.shippo_transaction_id)
  if (error) {
    console.error(`[shippo] void of ${order.shippo_transaction_id} accepted but order not reset:`, error.message)
    return { error: "Shippo is voiding the label, but the order couldn't be reset. Reload and check it." }
  }

  revalidatePath("/admin/orders")
  revalidatePath("/admin")
  revalidatePath("/account", "layout")
  // QUEUED/PENDING: Shippo waits on the carrier, up to 14 days, before the refund lands.
  return { pending: status !== "SUCCESS" }
}

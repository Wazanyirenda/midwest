"use server"

import { revalidatePath } from "next/cache"
import { z } from "zod"
import { supabaseAdmin as supabase } from "@/lib/supabase/admin"
import { requireAdmin, requireStaff } from "@/lib/admin"
import { getSiteSettings } from "@/lib/settings"
import { sendOrderStatusEmail } from "@/lib/email"
import { cancelPostagePrints, queuePostageLabel } from "@/lib/print"
import {
  buyLabel,
  easypostConfigured,
  EasyPostError,
  labelPdfUrl,
  missingShipFrom,
  missingShipTo,
  quoteLabel,
  refundLabel,
  shipmentState,
  type LabelRate,
} from "@/lib/easypost"

// A purchase still marked in progress after this long is treated as abandoned
// (a crash or timeout mid-buy), so the order isn't locked forever.
const PURCHASE_LOCK_MS = 2 * 60 * 1000

const orderIdSchema = z.string().uuid()
const rateIdSchema = z.string().regex(/^rate_[A-Za-z0-9]{1,64}$/)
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
  easypost_shipment_id: string | null
  easypost_label_id: string | null
}

const LABEL_ORDER_FIELDS =
  "id,order_code,email,status,shipping_address,tracking_number,cancellation_requested_at," +
  "archived_at,easypost_shipment_id,easypost_label_id"

async function loadOrder(orderId: string): Promise<LabelOrder | null> {
  const { data, error } = await supabase.from("orders").select(LABEL_ORDER_FIELDS).eq("id", orderId).maybeSingle()
  if (error) {
    console.error("[postage] order lookup failed:", error.message)
    return null
  }
  return data as unknown as LabelOrder | null
}

/** Why this order can't get a label right now, or null if it can. */
function blocked(order: LabelOrder): string | null {
  if (order.status !== "paid") return `Order is ${order.status}, not paid.`
  if (order.cancellation_requested_at) return "The customer asked to cancel. Decide that first."
  if (order.archived_at) return "Order is archived."
  if (order.tracking_number || order.easypost_label_id) return "Order already has a label."
  if (!order.shipping_address) return "Order has no shipping address."
  const missing = missingShipTo(order.shipping_address)
  if (missing.length) return `The shipping address is missing: ${missing.join(", ")}. Fix it with the customer first.`
  return null
}

async function ready(): Promise<string | null> {
  const settings = await getSiteSettings()
  if (!settings.postageLabelsEnabled) return "Postage labels are turned off in Settings."
  if (!easypostConfigured()) return "EasyPost isn't connected yet (EASYPOST_API_KEY is not set)."
  const missing = missingShipFrom(settings)
  if (missing.length) return `Set the ship-from ${missing.join(", ")} in Settings first.`
  return null
}

function failure(scope: string, e: unknown): string {
  console.error(`[postage] ${scope} failed:`, e instanceof Error ? e.message : e)
  return e instanceof EasyPostError && e.status === 401
    ? "EasyPost rejected the API key. Check EASYPOST_API_KEY."
    : "EasyPost didn't respond. Try again in a moment."
}

export type QuoteResult = { error?: string; rates?: LabelRate[]; notes?: string[] }

/**
 * Prices a label for one order. Staff: nothing is bought, and it is the same
 * address the orders page already shows them. The shipment is saved against
 * the order so the buy step can only use one of these rates.
 */
export async function quotePostageLabel(orderId: string, parcel: unknown): Promise<QuoteResult> {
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
    if (e instanceof EasyPostError && e.status === 422 && e.reasons.length) {
      // EasyPost couldn't build the shipment (a bad address, usually): its
      // reason is what staff need to fix it.
      return { error: "EasyPost couldn't price this shipment.", notes: e.reasons }
    }
    return { error: failure("quote", e) }
  }

  if (!quote.shipmentId) return { error: "EasyPost didn't return a shipment. Try again." }
  // Scoped to 'paid' with no label, so a quote can't attach to an order that
  // moved on while EasyPost was answering.
  const { error } = await supabase
    .from("orders")
    .update({ easypost_shipment_id: quote.shipmentId })
    .eq("id", order.id)
    .eq("status", "paid")
    .is("easypost_label_id", null)
  if (error) {
    console.error("[postage] saving shipment failed:", error.message)
    return { error: "Could not save the quote. Try again." }
  }

  if (quote.rates.length === 0) {
    return { error: "No rates came back for this address and box.", notes: quote.messages }
  }
  return { rates: quote.rates, notes: quote.messages }
}

export type BuyResult = {
  error?: string
  notes?: string[]
  trackingNumber?: string
  /** The label was sent to the Zebra. */
  printQueued?: boolean
  /** Bought, but it couldn't be sent to the printer. */
  printError?: string
}

/**
 * Buys the label for one of the order's quoted rates, saves the tracking
 * number, marks the order shipped and emails the customer — the same end
 * state as saving tracking by hand. Admin only: this spends money.
 */
export async function buyPostageLabel(orderId: string, rateId: string): Promise<BuyResult> {
  await requireAdmin()

  if (!orderIdSchema.safeParse(orderId).success) return { error: "Unknown order." }
  if (!rateIdSchema.safeParse(rateId).success) return { error: "Pick a rate first." }

  const notReady = await ready()
  if (notReady) return { error: notReady }

  const order = await loadOrder(orderId)
  if (!order) return { error: "Order not found." }
  const reason = blocked(order)
  if (reason) return { error: reason }
  const shipmentId = order.easypost_shipment_id
  if (!shipmentId) return { error: "Get rates for this order first." }

  // Claim the order before spending anything. Two clicks, or two admins, can
  // only ever get one claim, so only one label is bought.
  const staleBefore = new Date(Date.now() - PURCHASE_LOCK_MS).toISOString()
  const { data: claimed, error: claimError } = await supabase
    .from("orders")
    .update({ label_purchase_started_at: new Date().toISOString() })
    .eq("id", order.id)
    .eq("status", "paid")
    .eq("easypost_shipment_id", shipmentId)
    .is("easypost_label_id", null)
    .is("tracking_number", null)
    .is("cancellation_requested_at", null)
    .or(`label_purchase_started_at.is.null,label_purchase_started_at.lt.${staleBefore}`)
    .select("id")
  if (claimError) {
    console.error("[postage] purchase claim failed:", claimError.message)
    return { error: "Could not start the purchase. Try again." }
  }
  if (!claimed?.length) {
    return { error: "A label is already being bought for this order, or the order just changed. Reload the page." }
  }

  const release = () =>
    supabase.from("orders").update({ label_purchase_started_at: null }).eq("id", order.id)

  let rate: LabelRate | null
  try {
    rate = (await shipmentState(shipmentId, rateId)).rate
  } catch (e) {
    await release()
    return { error: failure("rate check", e) }
  }
  if (!rate) {
    await release()
    return { error: "That rate isn't from this order's latest quote. Get rates again." }
  }

  let bought: Awaited<ReturnType<typeof buyLabel>>
  try {
    // Picks up a label already bought on this shipment instead of buying twice.
    bought = await buyLabel(shipmentId, rate.id)
  } catch (e) {
    if (e instanceof EasyPostError && e.status >= 400 && e.status < 500 && e.status !== 401) {
      // EasyPost or the carrier said no, so nothing was bought.
      await release()
      console.error("[postage] purchase refused:", e.message)
      return { error: "The carrier refused the label.", notes: e.reasons }
    }
    // The lock is kept: a timeout may still have bought the label. Trying
    // again after it expires finds that label rather than buying another.
    console.error("[postage] purchase failed:", e instanceof Error ? e.message : e)
    return {
      error:
        "EasyPost didn't confirm the purchase. Try again in 2 minutes; if the label did go through, that picks it up without buying a second one.",
    }
  }
  if (bought.recovered) {
    console.warn(`[postage] ${order.order_code}: recovered label ${bought.labelId} from an earlier purchase`)
  }

  // Scoped to the claim, so nothing that changed the order meanwhile is overwritten.
  const { data: saved, error: saveError } = await supabase
    .from("orders")
    .update({
      tracking_number: bought.trackingNumber,
      tracking_carrier: rate.carrier,
      easypost_label_id: bought.labelId,
      label_service: `${rate.provider} ${rate.service}`.slice(0, 120),
      label_cost_cents: rate.amountCents,
      label_purchase_started_at: null,
      status: "shipped",
      updated_at: new Date().toISOString(),
    })
    .eq("id", order.id)
    .eq("status", "paid")
    .is("easypost_label_id", null)
    .select("id")
  if (saveError || !saved?.length) {
    // Paid for, but not saved against the order: void it rather than leave a
    // label nobody can find. Logged with the ids needed to sort it out by hand.
    console.error(
      `[postage] label ${bought.labelId} (${shipmentId}) for ${order.order_code} bought but not saved:`,
      saveError?.message ?? "order changed during purchase"
    )
    const refund = await refundLabel(shipmentId).catch(() => "rejected" as const)
    await release()
    return {
      error:
        refund === "rejected"
          ? `The label was bought but couldn't be saved, and voiding it failed. Refund tracking ${bought.trackingNumber} in the EasyPost dashboard.`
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
  }).catch((e) => console.error(`[postage] shipping email for ${order.order_code} failed:`, e))

  // Never throws, and a print problem doesn't undo the purchase: it is
  // reported alongside the tracking number, and the label can be reprinted.
  const printed = await queuePostageLabel(order.id, { auto: true })

  revalidatePath("/admin/orders")
  revalidatePath("/admin/printing")
  revalidatePath("/admin")
  revalidatePath("/account", "layout")
  return {
    trackingNumber: bought.trackingNumber,
    printQueued: !printed.error && !printed.skipped,
    printError: printed.error,
  }
}

export type LabelLinkResult = { error?: string; url?: string }

/** A link to the order's label as a 4x6 PDF, for printing from a browser. */
export async function postageLabelLink(orderId: string): Promise<LabelLinkResult> {
  await requireStaff()
  if (!orderIdSchema.safeParse(orderId).success) return { error: "Unknown order." }

  const order = await loadOrder(orderId)
  if (!order?.easypost_label_id || !order.easypost_shipment_id) {
    return { error: "This order has no postage label." }
  }
  try {
    const url = await labelPdfUrl(order.easypost_shipment_id)
    return url ? { url } : { error: "EasyPost has no label file for this order." }
  } catch (e) {
    return { error: failure("label link", e) }
  }
}

export type VoidResult = { error?: string; pending?: boolean }

/**
 * Voids an unused label and puts the order back to paid, so a new label can
 * be bought. Admin only, like buying. A label the carrier has already scanned
 * can't be refunded, and EasyPost says so.
 */
export async function voidPostageLabel(orderId: string): Promise<VoidResult> {
  await requireAdmin()
  if (!orderIdSchema.safeParse(orderId).success) return { error: "Unknown order." }
  if (!easypostConfigured()) return { error: "EasyPost isn't connected (EASYPOST_API_KEY is not set)." }

  const order = await loadOrder(orderId)
  if (!order?.easypost_label_id || !order.easypost_shipment_id) {
    return { error: "This order has no postage label." }
  }
  if (order.status !== "shipped") return { error: `Order is ${order.status}; only a shipped order's label can be voided.` }

  let status: Awaited<ReturnType<typeof refundLabel>>
  try {
    status = await refundLabel(order.easypost_shipment_id)
  } catch (e) {
    return { error: failure("void", e) }
  }
  if (status === "rejected") {
    return {
      error: "EasyPost refused to void this label. It has probably been scanned by the carrier already, or is too old.",
    }
  }

  // Before anything else: a refunded label must not come out of the printer.
  await cancelPostagePrints(order.id)

  // The order forgets the label below, so this line is what ties a refund that
  // EasyPost later rejects back to its order.
  console.warn(`[postage] voiding ${order.easypost_shipment_id} for ${order.order_code}: ${status}`)

  const { error } = await supabase
    .from("orders")
    .update({
      status: "paid",
      tracking_number: null,
      tracking_carrier: null,
      easypost_label_id: null,
      easypost_shipment_id: null,
      label_service: null,
      label_cost_cents: null,
      updated_at: new Date().toISOString(),
    })
    .eq("id", order.id)
    .eq("status", "shipped")
    .eq("easypost_label_id", order.easypost_label_id)
  if (error) {
    console.error(`[postage] void of ${order.easypost_shipment_id} accepted but order not reset:`, error.message)
    return { error: "EasyPost is voiding the label, but the order couldn't be reset. Reload and check it." }
  }

  revalidatePath("/admin/orders")
  revalidatePath("/admin/printing")
  revalidatePath("/admin")
  revalidatePath("/account", "layout")
  // Submitted: EasyPost waits on the carrier (USPS takes 15+ days) before the refund lands.
  return { pending: status !== "refunded" }
}

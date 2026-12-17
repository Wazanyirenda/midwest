import { NextResponse, after } from "next/server"
import { revalidatePath } from "next/cache"
import { supabaseAdmin as supabase } from "@/lib/supabase/admin"
import { sendOrderStatusEmail } from "@/lib/email"
import { easypostConfigured, getTracker, validWebhookSignature } from "@/lib/easypost"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

const TRACKER_ID = /^trk_[A-Za-z0-9]{1,64}$/
// A tracker event is a few KB; nothing legitimate comes close to this.
const MAX_BODY_BYTES = 256 * 1024

/**
 * EasyPost's tracker.updated webhook: marks an order delivered.
 *
 * Signed: X-Hmac-Signature is checked against EASYPOST_WEBHOOK_SECRET over the
 * raw body before anything is parsed. Even then the body only says which
 * tracker to look at — the delivered status is read back from EasyPost with
 * our own key, and must belong to the shipment saved on the order.
 */
export async function POST(request: Request) {
  const secret = process.env.EASYPOST_WEBHOOK_SECRET
  if (!secret || !easypostConfigured()) {
    console.error("[easypost-webhook] missing EASYPOST_WEBHOOK_SECRET or EASYPOST_API_KEY")
    return NextResponse.json({ error: "not configured" }, { status: 500 })
  }

  const declared = Number(request.headers.get("content-length") ?? 0)
  if (declared > MAX_BODY_BYTES) return NextResponse.json({ error: "too large" }, { status: 400 })
  const raw = new Uint8Array(await request.arrayBuffer())
  if (raw.byteLength > MAX_BODY_BYTES) return NextResponse.json({ error: "too large" }, { status: 400 })

  if (!validWebhookSignature(raw, request.headers.get("x-hmac-signature"), secret)) {
    return NextResponse.json({ error: "invalid signature" }, { status: 400 })
  }

  let event: { description?: unknown; result?: { id?: unknown; object?: unknown } } | null
  try {
    event = JSON.parse(new TextDecoder().decode(raw)) as typeof event
  } catch {
    return NextResponse.json({ error: "invalid body" }, { status: 400 })
  }
  if (event?.description !== "tracker.updated" || event.result?.object !== "Tracker") {
    return NextResponse.json({ received: true })
  }
  const trackerId = typeof event.result.id === "string" ? event.result.id : ""
  if (!TRACKER_ID.test(trackerId)) return NextResponse.json({ received: true })

  let tracker: Awaited<ReturnType<typeof getTracker>>
  try {
    tracker = await getTracker(trackerId)
  } catch (e) {
    console.error("[easypost-webhook] tracker lookup failed:", e instanceof Error ? e.message : e)
    // 500 so EasyPost retries: the event was real, we just couldn't confirm it.
    return NextResponse.json({ error: "tracker lookup failed" }, { status: 500 })
  }
  if (!tracker?.trackingCode || !tracker.shipmentId) return NextResponse.json({ received: true })

  // Only labels bought here, matched on both the tracking number and the
  // shipment, and only while they are in transit.
  const { data: order, error } = await supabase
    .from("orders")
    .select("id,order_code,email")
    .eq("tracking_number", tracker.trackingCode)
    .eq("easypost_shipment_id", tracker.shipmentId)
    .eq("status", "shipped")
    .not("easypost_label_id", "is", null)
    .maybeSingle()
  if (error) {
    console.error("[easypost-webhook] order lookup failed:", error.message)
    return NextResponse.json({ error: "lookup failed" }, { status: 500 })
  }
  if (!order) return NextResponse.json({ received: true })

  if (tracker.status === "return_to_sender" || tracker.status === "failure") {
    console.warn(`[easypost-webhook] ${order.order_code} tracking is ${tracker.status}`)
  }
  if (tracker.status !== "delivered") return NextResponse.json({ received: true })

  // Scoped to 'shipped', so a redelivered event changes nothing and emails no one.
  const { data: updated, error: updateError } = await supabase
    .from("orders")
    .update({ status: "delivered", updated_at: new Date().toISOString() })
    .eq("id", order.id)
    .eq("status", "shipped")
    .select("id")
  if (updateError) {
    console.error("[easypost-webhook] marking delivered failed:", updateError.message)
    return NextResponse.json({ error: "update failed" }, { status: 500 })
  }

  if (updated?.length) {
    // After the response: EasyPost gives a webhook 7 seconds before it retries.
    after(async () => {
      await sendOrderStatusEmail({
        id: order.id,
        order_code: order.order_code,
        email: order.email,
        status: "delivered",
      }).catch((e) => console.error(`[easypost-webhook] delivered email for ${order.order_code} failed:`, e))
      revalidatePath("/admin/orders")
      revalidatePath("/account", "layout")
    })
  }
  return NextResponse.json({ received: true })
}

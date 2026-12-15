import { createHash, timingSafeEqual } from "node:crypto"
import { NextResponse, after } from "next/server"
import { revalidatePath } from "next/cache"
import { supabaseAdmin as supabase } from "@/lib/supabase/admin"
import { sendOrderStatusEmail } from "@/lib/email"
import { shippoConfigured, trackingStatus } from "@/lib/shippo"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

const TRACKING = /^[A-Z0-9]{8,40}$/

/**
 * Shippo's track_updated webhook: marks an order delivered.
 *
 * Shippo signs webhooks only once its sales team enables HMAC, so by default
 * a request carries nothing but the ?token= set on the webhook URL. The body
 * is therefore never trusted: it only says which tracking number to look at,
 * and the delivered status is read back from Shippo with our own key. A forged
 * request can at most make us check a real package's status.
 */
export async function POST(request: Request) {
  const expected = process.env.SHIPPO_WEBHOOK_TOKEN
  if (!expected || !shippoConfigured()) {
    console.error("[shippo-webhook] missing SHIPPO_WEBHOOK_TOKEN or SHIPPO_API_KEY")
    return NextResponse.json({ error: "not configured" }, { status: 500 })
  }

  const token = new URL(request.url).searchParams.get("token") ?? ""
  // Hashed first so the comparison is constant-time whatever the lengths.
  const digest = (v: string) => createHash("sha256").update(v).digest()
  if (!timingSafeEqual(digest(token), digest(expected))) {
    return NextResponse.json({ error: "invalid token" }, { status: 400 })
  }

  const body = (await request.json().catch(() => null)) as {
    event?: unknown
    data?: { tracking_number?: unknown }
  } | null
  if (body?.event !== "track_updated") return NextResponse.json({ received: true })

  const raw = body.data?.tracking_number
  const trackingNumber = typeof raw === "string" ? raw.replace(/\s+/g, "").toUpperCase() : ""
  if (!TRACKING.test(trackingNumber)) return NextResponse.json({ received: true })

  // Only labels bought through Shippo, and only while they are in transit.
  const { data: order, error } = await supabase
    .from("orders")
    .select("id,order_code,email,tracking_carrier")
    .eq("tracking_number", trackingNumber)
    .eq("status", "shipped")
    .not("shippo_transaction_id", "is", null)
    .maybeSingle()
  if (error) {
    console.error("[shippo-webhook] order lookup failed:", error.message)
    return NextResponse.json({ error: "lookup failed" }, { status: 500 })
  }
  if (!order?.tracking_carrier) return NextResponse.json({ received: true })

  let status: string | null
  try {
    status = await trackingStatus(order.tracking_carrier, trackingNumber)
  } catch (e) {
    console.error("[shippo-webhook] tracking lookup failed:", e instanceof Error ? e.message : e)
    // 500 so Shippo retries: the event was real, we just couldn't confirm it.
    return NextResponse.json({ error: "tracking lookup failed" }, { status: 500 })
  }

  if (status === "RETURNED" || status === "FAILURE") {
    console.warn(`[shippo-webhook] ${order.order_code} tracking is ${status}`)
  }
  if (status !== "DELIVERED") return NextResponse.json({ received: true })

  // Scoped to 'shipped', so a redelivered event changes nothing and emails no one.
  const { data: updated, error: updateError } = await supabase
    .from("orders")
    .update({ status: "delivered", updated_at: new Date().toISOString() })
    .eq("id", order.id)
    .eq("status", "shipped")
    .select("id")
  if (updateError) {
    console.error("[shippo-webhook] marking delivered failed:", updateError.message)
    return NextResponse.json({ error: "update failed" }, { status: 500 })
  }

  if (updated?.length) {
    // After the response: Shippo gives a webhook 3 seconds before it retries.
    after(async () => {
      await sendOrderStatusEmail({
        id: order.id,
        order_code: order.order_code,
        email: order.email,
        status: "delivered",
      }).catch((e) => console.error(`[shippo-webhook] delivered email for ${order.order_code} failed:`, e))
      revalidatePath("/admin/orders")
      revalidatePath("/account", "layout")
    })
  }
  return NextResponse.json({ received: true })
}

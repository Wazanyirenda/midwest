import { NextResponse } from "next/server"
import { z } from "zod"
import { supabaseAdmin as supabase } from "@/lib/supabase/admin"
import { requireStaff } from "@/lib/admin"
import { postageLabelPdf } from "@/lib/postage-pdf"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

/**
 * The order's postage label as an exact 4x6 PDF, for printing from a browser.
 * Staff only, checked here (the middleware is not the boundary). Drawn per
 * request and never cached: it carries the customer's address.
 */
export async function GET(_request: Request, { params }: { params: Promise<{ orderId: string }> }) {
  try {
    await requireStaff()
  } catch {
    return NextResponse.json({ error: "not authorized" }, { status: 403 })
  }

  const { orderId } = await params
  if (!z.string().uuid().safeParse(orderId).success) {
    return NextResponse.json({ error: "unknown order" }, { status: 404 })
  }

  const { data: order, error } = await supabase
    .from("orders")
    .select("order_code,easypost_shipment_id,easypost_label_id")
    .eq("id", orderId)
    .maybeSingle()
  if (error) {
    console.error("[postage-label] order lookup failed:", error.message)
    return NextResponse.json({ error: "lookup failed" }, { status: 500 })
  }
  if (!order?.easypost_shipment_id || !order.easypost_label_id) {
    return NextResponse.json({ error: "this order has no postage label" }, { status: 404 })
  }

  let pdf: Uint8Array
  try {
    pdf = await postageLabelPdf(order.easypost_shipment_id as string)
  } catch (e) {
    console.error(`[postage-label] ${order.order_code} failed:`, e instanceof Error ? e.message : e)
    return NextResponse.json({ error: "could not load the label from EasyPost" }, { status: 502 })
  }

  return new NextResponse(Buffer.from(pdf), {
    headers: {
      "Content-Type": "application/pdf",
      "Content-Disposition": `inline; filename="postage-label-${order.order_code}.pdf"`,
      "Cache-Control": "private, no-store",
    },
  })
}

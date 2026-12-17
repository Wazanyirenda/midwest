"use server"

import { revalidatePath } from "next/cache"
import { z } from "zod"
import { requireStaff } from "@/lib/admin"
import { queueOrderPrint, queuePostageLabel } from "@/lib/print"

type Result = { error?: string }

/** label: the shop's packing label. postage: the EasyPost postage label. */
export type PrintKind = "label" | "receipt" | "postage"

/**
 * Queues a shipping label or a receipt by hand — a jam, a mis-scan, or an
 * order that came in while auto-print was off. Staff, not admin: orders are
 * staff-reachable (AGENTS.md §3), and this only reprints what the shop already
 * has.
 *
 * Forced, so it ignores the auto-print settings: pressing the button is the
 * instruction.
 */
export async function reprintOrder(orderId: string, kind: PrintKind): Promise<Result> {
  await requireStaff()

  if (!z.string().uuid().safeParse(orderId).success) {
    return { error: "Invalid order." }
  }
  if (kind !== "label" && kind !== "receipt" && kind !== "postage") {
    return { error: "Invalid print type." }
  }

  // A postage label is checked again when it is drawn: one voided since the
  // page loaded is refused there rather than printed.
  const result =
    kind === "postage" ? await queuePostageLabel(orderId, { auto: false }) : await queueOrderPrint(orderId, kind)
  if (result.error) return result

  revalidatePath("/admin/orders")
  revalidatePath("/admin/printing")
  revalidatePath("/admin")
  return {}
}

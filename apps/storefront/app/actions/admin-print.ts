"use server"

import { revalidatePath } from "next/cache"
import { z } from "zod"
import { requireAdmin, requireStaff } from "@/lib/admin"
import { supabaseAdmin as supabase } from "@/lib/supabase/admin"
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

const jobIdSchema = z.string().uuid()

function revalidatePrinting() {
  revalidatePath("/admin/printing")
  revalidatePath("/admin")
}

/**
 * Archives one failed print job: it leaves the list and the "failed" counts
 * but is kept, and can be restored. Staff, like reprinting — it changes
 * nothing that prints. Only failed jobs: a queued one must still print.
 */
export async function archivePrintJob(jobId: string): Promise<Result> {
  await requireStaff()
  if (!jobIdSchema.safeParse(jobId).success) return { error: "Unknown print job." }

  const { data, error } = await supabase
    .from("print_jobs")
    .update({ archived_at: new Date().toISOString() })
    .eq("id", jobId)
    .eq("status", "failed")
    .is("archived_at", null)
    .select("id")
  if (error) {
    console.error("[print] archive failed:", error.message)
    return { error: "Could not archive it. Try again." }
  }
  if (!data?.length) return { error: "Only failed jobs can be archived. Reload the page." }
  revalidatePrinting()
  return {}
}

/** Archives every failed job at once. */
export async function archiveFailedPrintJobs(): Promise<Result & { count?: number }> {
  await requireStaff()

  const { data, error } = await supabase
    .from("print_jobs")
    .update({ archived_at: new Date().toISOString() })
    .eq("status", "failed")
    .is("archived_at", null)
    .select("id")
  if (error) {
    console.error("[print] archive all failed:", error.message)
    return { error: "Could not archive them. Try again." }
  }
  revalidatePrinting()
  return { count: data?.length ?? 0 }
}

/** Puts an archived job back on the list. */
export async function restorePrintJob(jobId: string): Promise<Result> {
  await requireStaff()
  if (!jobIdSchema.safeParse(jobId).success) return { error: "Unknown print job." }

  const { error } = await supabase
    .from("print_jobs")
    .update({ archived_at: null })
    .eq("id", jobId)
    .not("archived_at", "is", null)
  if (error) {
    console.error("[print] restore failed:", error.message)
    return { error: "Could not restore it. Try again." }
  }
  revalidatePrinting()
  return {}
}

/**
 * Deletes a failed job for good. Admin only, and never a job that is queued,
 * on its way or printed: those are the record of what went to the printer.
 */
export async function deletePrintJob(jobId: string): Promise<Result> {
  await requireAdmin()
  if (!jobIdSchema.safeParse(jobId).success) return { error: "Unknown print job." }

  const { data, error } = await supabase
    .from("print_jobs")
    .delete()
    .eq("id", jobId)
    .eq("status", "failed")
    .select("id")
  if (error) {
    console.error("[print] delete failed:", error.message)
    return { error: "Could not delete it. Try again." }
  }
  if (!data?.length) return { error: "Only failed jobs can be deleted. Reload the page." }
  revalidatePrinting()
  return {}
}

"use client"

import { useState, useTransition } from "react"
import { useRouter } from "next/navigation"
import { Archive, ArchiveRestore, Trash2 } from "lucide-react"
import {
  archiveFailedPrintJobs,
  archivePrintJob,
  deletePrintJob,
  restorePrintJob,
} from "@/app/actions/admin-print"

const buttonCls =
  "inline-flex items-center gap-1 rounded-lg border px-2.5 py-1 text-xs font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-40"

/** Archive or restore one failed job, and — for admins — delete it. */
export function PrintJobActions({
  jobId,
  archived,
  canDelete,
}: {
  jobId: string
  archived: boolean
  canDelete: boolean
}) {
  const router = useRouter()
  const [error, setError] = useState<string | null>(null)
  const [pending, startTransition] = useTransition()

  function run(action: () => Promise<{ error?: string }>) {
    setError(null)
    startTransition(async () => {
      const result = await action()
      if (result.error) {
        setError(result.error)
        return
      }
      router.refresh()
    })
  }

  function onDelete() {
    if (!window.confirm("Delete this failed print job for good? This can't be undone.")) return
    run(() => deletePrintJob(jobId))
  }

  return (
    <div className="flex items-center justify-end gap-1.5">
      {archived ? (
        <button
          onClick={() => run(() => restorePrintJob(jobId))}
          disabled={pending}
          className={`${buttonCls} border-sand-300 text-sand-700 hover:bg-sand-50`}
        >
          <ArchiveRestore size={12} strokeWidth={2} />
          Restore
        </button>
      ) : (
        <button
          onClick={() => run(() => archivePrintJob(jobId))}
          disabled={pending}
          className={`${buttonCls} border-sand-300 text-sand-700 hover:bg-sand-50`}
        >
          <Archive size={12} strokeWidth={2} />
          Archive
        </button>
      )}
      {canDelete && (
        <button
          onClick={onDelete}
          disabled={pending}
          className={`${buttonCls} border-red-200 text-red-700 hover:bg-red-50`}
        >
          <Trash2 size={12} strokeWidth={2} />
          Delete
        </button>
      )}
      {error && (
        <span role="alert" className="text-xs font-medium text-red-600">
          {error}
        </span>
      )}
    </div>
  )
}

/** Archives every failed job, from the warning at the top of the page. */
export function ArchiveFailedButton() {
  const router = useRouter()
  const [error, setError] = useState<string | null>(null)
  const [pending, startTransition] = useTransition()

  function onClick() {
    setError(null)
    startTransition(async () => {
      const result = await archiveFailedPrintJobs()
      if (result.error) {
        setError(result.error)
        return
      }
      router.refresh()
    })
  }

  return (
    <span className="inline-flex items-center gap-2">
      <button
        onClick={onClick}
        disabled={pending}
        className={`${buttonCls} border-red-300 bg-white text-red-800 hover:bg-red-100`}
      >
        <Archive size={12} strokeWidth={2} />
        {pending ? "Archiving…" : "Archive all failed"}
      </button>
      {error && (
        <span role="alert" className="text-xs font-medium text-red-600">
          {error}
        </span>
      )}
    </span>
  )
}

"use client"

import { useRef, useState, useTransition } from "react"
import { Download, Upload } from "lucide-react"
import {
  exportPirateShipCsv,
  importPirateShipTracking,
  type ImportResult,
} from "@/app/actions/admin-shipping"

export function PirateShipPanel({ canImport }: { canImport: boolean }) {
  const [exportNote, setExportNote] = useState<string | null>(null)
  const [exportError, setExportError] = useState<string | null>(null)
  const [result, setResult] = useState<ImportResult | null>(null)
  const [exporting, startExport] = useTransition()
  const [importing, startImport] = useTransition()
  const fileRef = useRef<HTMLInputElement>(null)

  function onExport() {
    setExportNote(null)
    setExportError(null)
    startExport(async () => {
      const r = await exportPirateShipCsv()
      if (r.error || !r.csv || !r.filename) {
        setExportError(r.error ?? "Could not export.")
        return
      }
      const url = URL.createObjectURL(new Blob([r.csv], { type: "text/csv;charset=utf-8" }))
      const a = document.createElement("a")
      a.href = url
      a.download = r.filename
      a.click()
      URL.revokeObjectURL(url)
      setExportNote(`${r.count} order${r.count === 1 ? "" : "s"} exported`)
    })
  }

  function onImport(file: File) {
    setResult(null)
    const form = new FormData()
    form.append("file", file)
    startImport(async () => {
      setResult(await importPirateShipTracking(form))
      if (fileRef.current) fileRef.current.value = ""
    })
  }

  return (
    <section className="rounded-2xl border border-sand-200 bg-white p-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-sm font-semibold text-sand-900">Pirate Ship</h2>
          <p className="mt-0.5 text-xs text-sand-600">
            Export paid orders to buy labels in Pirate Ship. Then upload Pirate Ship&apos;s shipment
            export here to add tracking, mark the orders shipped, and email each customer.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            onClick={onExport}
            disabled={exporting}
            className="inline-flex items-center gap-1.5 rounded-lg border border-sand-300 px-3 py-1.5 text-xs font-medium text-sand-700 transition-colors hover:bg-sand-50 disabled:opacity-40"
          >
            <Download size={13} strokeWidth={2} />
            {exporting ? "Exporting…" : "Export orders for Pirate Ship"}
          </button>
          {canImport && (
            <label
              className={`inline-flex cursor-pointer items-center gap-1.5 rounded-lg bg-sand-800 px-3 py-1.5 text-xs font-medium text-white transition-colors hover:bg-ink ${importing ? "pointer-events-none opacity-50" : ""}`}
            >
              <Upload size={13} strokeWidth={2} />
              {importing ? "Importing…" : "Upload tracking (CSV)"}
              <input
                ref={fileRef}
                type="file"
                accept=".csv,text/csv"
                className="sr-only"
                onChange={(e) => {
                  const file = e.target.files?.[0]
                  if (file) onImport(file)
                }}
              />
            </label>
          )}
        </div>
      </div>

      {exportNote && <p className="mt-2 text-xs text-brand-700">{exportNote}</p>}
      {exportError && <p role="alert" className="mt-2 text-xs font-medium text-red-600">{exportError}</p>}

      {result?.error && <p role="alert" className="mt-2 text-xs font-medium text-red-600">{result.error}</p>}
      {result && !result.error && (
        <div className="mt-3 space-y-2 text-xs">
          <p className="text-brand-700">
            {result.shipped?.length
              ? `Shipped ${result.shipped.length}: ${result.shipped.join(", ")}`
              : "No orders were marked shipped."}
          </p>
          {!!result.skipped?.length && (
            <ul className="space-y-0.5 text-sand-700">
              {result.skipped.map((s) => (
                <li key={s.orderCode + s.reason}>
                  <span className="font-mono">{s.orderCode}</span>: {s.reason}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </section>
  )
}

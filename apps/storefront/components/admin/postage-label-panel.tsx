"use client"

import { useState, useTransition } from "react"
import { useRouter } from "next/navigation"
import { Ban, Printer, Truck } from "lucide-react"
import { ReprintButton } from "@/components/admin/reprint-button"
import {
  buyPostageLabel,
  quotePostageLabel,
  postageLabelLink,
  voidPostageLabel,
} from "@/app/actions/admin-postage"
import type { LabelRate, Parcel } from "@/lib/easypost"
import { formatPrice } from "@/lib/utils"

const inputCls =
  "w-16 rounded-lg border border-sand-300 px-2 py-1 text-sm text-sand-800 focus:border-brand-500 focus:outline-none"

function Notes({ error, notes }: { error?: string | null; notes?: string[] }) {
  if (!error && !notes?.length) return null
  return (
    <div className="mt-2 space-y-0.5 text-xs">
      {error && <p role="alert" className="font-medium text-red-600">{error}</p>}
      {notes?.map((n) => (
        <p key={n} className="text-sand-600">{n}</p>
      ))}
    </div>
  )
}

/** Buy a postage label for a paid order: box, rates, buy. */
export function PostageBuyLabel({
  orderId,
  defaults,
  canBuy,
}: {
  orderId: string
  defaults: Parcel
  canBuy: boolean
}) {
  const router = useRouter()
  const [open, setOpen] = useState(false)
  const [box, setBox] = useState(defaults)
  const [rates, setRates] = useState<LabelRate[] | null>(null)
  const [chosen, setChosen] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [notes, setNotes] = useState<string[]>([])
  const [quoting, startQuote] = useTransition()
  const [buying, startBuy] = useTransition()

  function setDim(key: keyof Parcel, value: string) {
    setBox((b) => ({ ...b, [key]: Number(value) }))
    // A new box means new prices; the old rates belong to the old quote.
    setRates(null)
    setChosen(null)
  }

  function onQuote() {
    setError(null)
    setNotes([])
    startQuote(async () => {
      const r = await quotePostageLabel(orderId, box)
      setRates(r.rates ?? null)
      setChosen(r.rates?.[0]?.id ?? null)
      setError(r.error ?? null)
      setNotes(r.notes ?? [])
    })
  }

  function onBuy() {
    const rate = rates?.find((r) => r.id === chosen)
    if (!rate) return
    if (!window.confirm(`Buy a ${rate.provider} ${rate.service} label for ${formatPrice(rate.amountCents)}? The customer is emailed their tracking number.`)) {
      return
    }
    setError(null)
    setNotes([])
    startBuy(async () => {
      const r = await buyPostageLabel(orderId, rate.id)
      if (r.error) {
        setError(r.error)
        setNotes(r.notes ?? [])
        return
      }
      // This panel goes away on refresh, so a print problem is shown here.
      if (r.printError) {
        window.alert(`Label bought (tracking ${r.trackingNumber}), but it didn't reach the printer: ${r.printError} Use "Print on Zebra" on the order to try again.`)
      }
      router.refresh()
    })
  }

  if (!open) {
    return (
      <button
        onClick={() => setOpen(true)}
        className="inline-flex items-center gap-1.5 rounded-lg bg-brand-600 px-3 py-1.5 text-xs font-medium text-white transition-colors hover:bg-brand-700"
      >
        <Truck size={13} strokeWidth={2} />
        Buy postage label
      </button>
    )
  }

  return (
    <div className="w-full rounded-lg border border-sand-200 bg-sand-50 p-3 text-sm">
      <div className="flex flex-wrap items-end gap-2">
        {(
          [
            ["lengthIn", "L (in)"],
            ["widthIn", "W (in)"],
            ["heightIn", "H (in)"],
            ["weightOz", "Weight (oz)"],
          ] as const
        ).map(([key, label]) => (
          <label key={key} className="flex flex-col gap-0.5 text-xs text-sand-600">
            {label}
            <input
              type="number"
              min={0.1}
              step={0.1}
              value={Number.isFinite(box[key]) ? box[key] : ""}
              onChange={(e) => setDim(key, e.target.value)}
              className={inputCls}
            />
          </label>
        ))}
        <button
          onClick={onQuote}
          disabled={quoting || buying}
          className="rounded-lg border border-sand-300 bg-white px-3 py-1.5 text-xs font-medium text-sand-700 hover:bg-sand-100 disabled:opacity-50"
        >
          {quoting ? "Getting rates…" : rates ? "Refresh rates" : "Get rates"}
        </button>
        <button onClick={() => setOpen(false)} className="px-2 py-1.5 text-xs text-sand-600 hover:text-sand-900">
          Close
        </button>
      </div>

      {rates && rates.length > 0 && (
        <fieldset className="mt-3 space-y-1">
          <legend className="sr-only">Rates</legend>
          {rates.map((r) => (
            <label
              key={r.id}
              className={`flex cursor-pointer items-center justify-between gap-3 rounded-lg border px-3 py-1.5 ${chosen === r.id ? "border-brand-500 bg-white" : "border-sand-200 bg-white/60"}`}
            >
              <span className="flex items-center gap-2">
                <input type="radio" name={`rate-${orderId}`} checked={chosen === r.id} onChange={() => setChosen(r.id)} />
                <span className="text-sand-800">
                  {r.provider} {r.service}
                </span>
                {r.days != null && <span className="text-xs text-sand-600">~{r.days} day{r.days === 1 ? "" : "s"}</span>}
              </span>
              <span className="font-semibold text-sand-900">{formatPrice(r.amountCents)}</span>
            </label>
          ))}
          {canBuy ? (
            <button
              onClick={onBuy}
              disabled={!chosen || buying}
              className="mt-2 rounded-lg bg-sand-800 px-3 py-1.5 text-xs font-medium text-white hover:bg-ink disabled:opacity-50"
            >
              {buying ? "Buying…" : "Buy selected label"}
            </button>
          ) : (
            <p className="mt-2 text-xs text-sand-600">An admin buys the label.</p>
          )}
        </fieldset>
      )}

      <Notes error={error} notes={notes} />
    </div>
  )
}

/** The bought label: print it, or void it while it's unused. */
export function PostageLabelActions({
  orderId,
  service,
  costCents,
  canVoid,
  canPrint,
}: {
  orderId: string
  service: string | null
  costCents: number | null
  canVoid: boolean
  /** The label is still live, so it may go to the Zebra. */
  canPrint: boolean
}) {
  const router = useRouter()
  const [error, setError] = useState<string | null>(null)
  const [note, setNote] = useState<string | null>(null)
  const [opening, startOpen] = useTransition()
  const [voiding, startVoid] = useTransition()

  function onOpen() {
    setError(null)
    // Opened before the request, so the browser doesn't treat it as a popup.
    const tab = window.open("", "_blank")
    startOpen(async () => {
      const r = await postageLabelLink(orderId)
      if (!r.url) {
        tab?.close()
        setError(r.error ?? "Could not open the label.")
        return
      }
      if (tab) {
        tab.opener = null
        tab.location.href = r.url
      } else {
        window.location.href = r.url
      }
    })
  }

  function onVoid() {
    if (!window.confirm("Void this label and get the postage back? The order goes back to paid so a new label can be bought. The customer has already been emailed this tracking number.")) {
      return
    }
    setError(null)
    startVoid(async () => {
      const r = await voidPostageLabel(orderId)
      if (r.error) {
        setError(r.error)
        return
      }
      setNote(r.pending ? "Voided. EasyPost refunds it once the carrier confirms (USPS takes 15 days or more)." : "Voided and refunded.")
      router.refresh()
    })
  }

  return (
    <div className="text-xs">
      <div className="flex flex-wrap items-center gap-2">
        {service && (
          <span className="text-sand-600">
            {service}
            {costCents != null && ` · ${formatPrice(costCents)}`}
          </span>
        )}
        <button
          onClick={onOpen}
          disabled={opening}
          className="inline-flex items-center gap-1 rounded-lg border border-sand-300 px-2.5 py-1 font-medium text-sand-700 hover:bg-sand-50 disabled:opacity-50"
        >
          <Printer size={12} strokeWidth={2} />
          {opening ? "Opening…" : "Postage label"}
        </button>
        {canPrint && <ReprintButton orderId={orderId} kind="postage" />}
        {canVoid && (
          <button
            onClick={onVoid}
            disabled={voiding}
            className="inline-flex items-center gap-1 rounded-lg border border-red-200 px-2.5 py-1 font-medium text-red-700 hover:bg-red-50 disabled:opacity-50"
          >
            <Ban size={12} strokeWidth={2} />
            {voiding ? "Voiding…" : "Void label"}
          </button>
        )}
      </div>
      {note && <p className="mt-1 text-brand-700">{note}</p>}
      {error && <p role="alert" className="mt-1 font-medium text-red-600">{error}</p>}
    </div>
  )
}

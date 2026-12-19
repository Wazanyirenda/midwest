import "server-only"
import { createHmac, timingSafeEqual } from "node:crypto"
import type { SiteSettings } from "@/lib/settings"

/**
 * EasyPost — postage labels for the admin Orders page.
 *
 * Plain fetch against the REST API rather than the SDK: a handful of
 * endpoints, and every response is narrowed below before anything reads it.
 * The API key is a per-environment secret, so it is an env var (AGENTS.md §2).
 * A test key buys free sample labels; a production key spends money.
 */

const BASE_URL = "https://api.easypost.com/v2"
// Buying a label waits on the carrier, which is occasionally slow.
const TIMEOUT_MS = 25_000

/** The carriers orders.tracking_carrier accepts, keyed by EasyPost's name. */
const CARRIER_BY_NAME = {
  usps: "usps",
  ups: "ups",
  fedex: "fedex",
  dhlexpress: "dhl",
} as const
export type Carrier = (typeof CARRIER_BY_NAME)[keyof typeof CARRIER_BY_NAME]

export type Parcel = { lengthIn: number; widthIn: number; heightIn: number; weightOz: number }

export type LabelRate = {
  id: string
  carrier: Carrier
  provider: string
  service: string
  days: number | null
  amountCents: number
}

export class EasyPostError extends Error {
  constructor(
    message: string,
    readonly status: number,
    /** The carrier's or EasyPost's reason, safe to show staff. */
    readonly reasons: string[] = []
  ) {
    super(message)
  }
}

/** Whether labels can be bought at all. Never returns the key. */
export function easypostConfigured(): boolean {
  return Boolean(process.env.EASYPOST_API_KEY)
}

function obj(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : {}
}

function str(value: unknown): string {
  return typeof value === "string" ? value : ""
}

/**
 * The human-readable lines of an EasyPost error ("Invalid address", a carrier
 * refusal). Field values are left out: they can echo the customer's address.
 */
function errorReasons(body: unknown): string[] {
  const error = obj(obj(body).error)
  const lines = [str(error.message)]
  for (const item of Array.isArray(error.errors) ? error.errors : []) {
    lines.push(str(obj(item).message))
  }
  return lines.map((l) => l.slice(0, 300)).filter(Boolean)
}

async function easypost(
  path: string,
  init?: { method?: string; body?: unknown; query?: Record<string, string> }
): Promise<unknown> {
  const key = process.env.EASYPOST_API_KEY
  if (!key) throw new EasyPostError("EASYPOST_API_KEY is not set", 0)

  const query = init?.query ? `?${new URLSearchParams(init.query)}` : ""
  const response = await fetch(`${BASE_URL}${path}${query}`, {
    method: init?.method ?? "GET",
    headers: {
      // Basic auth with the key as the username and no password.
      Authorization: `Basic ${Buffer.from(`${key}:`).toString("base64")}`,
      "Content-Type": "application/json",
    },
    body: init?.body === undefined ? undefined : JSON.stringify(init.body),
    cache: "no-store",
    signal: AbortSignal.timeout(TIMEOUT_MS),
  })

  if (!response.ok) {
    const body = await response.json().catch(() => null)
    const reasons = errorReasons(body)
    const code = str(obj(obj(body).error).code)
    throw new EasyPostError(
      `EasyPost ${path.split("/")[1]} ${response.status} ${code}`.trim(),
      response.status,
      reasons
    )
  }
  return response.json()
}

/** "GroundAdvantage" → "Ground Advantage". */
function serviceName(raw: string): string {
  return raw.replace(/([a-z])([A-Z])/g, "$1 $2").slice(0, 80) || "Unknown service"
}

function carrierOf(name: string): Carrier | null {
  const key = name.trim().toLowerCase().replace(/[\s_-]+/g, "")
  return key in CARRIER_BY_NAME ? CARRIER_BY_NAME[key as keyof typeof CARRIER_BY_NAME] : null
}

/** Rates from carriers we can track, in USD (costs are stored in cents), cheapest first. */
function offeredRates(raw: unknown): LabelRate[] {
  const rates: LabelRate[] = []
  for (const item of Array.isArray(raw) ? raw : []) {
    const r = obj(item)
    const carrier = carrierOf(str(r.carrier))
    const amount = Number.parseFloat(str(r.rate))
    const currency = str(r.currency) || "USD"
    if (!carrier || !str(r.id) || !Number.isFinite(amount) || currency !== "USD") continue
    rates.push({
      id: str(r.id),
      carrier,
      provider: str(r.carrier),
      service: serviceName(str(r.service)),
      days: typeof r.delivery_days === "number" ? r.delivery_days : null,
      amountCents: Math.round(amount * 100),
    })
  }
  return rates.sort((x, y) => x.amountCents - y.amountCents)
}

/**
 * Carrier notes from rating ("no rates for this ZIP"), safe to show staff.
 * Only from carriers we offer: EasyPost also rates every carrier on the
 * account (Canada Post, export services), and their refusals are just noise.
 */
function rateMessages(raw: unknown): string[] {
  return (Array.isArray(raw) ? raw : [])
    .filter((m) => carrierOf(str(obj(m).carrier)) !== null)
    .map((m) => {
      const o = obj(m)
      const carrier = str(o.carrier)
      const message = str(o.message).slice(0, 300)
      return message ? (carrier ? `${carrier}: ${message}` : message) : ""
    })
    .filter(Boolean)
}

/** What the owner must fill in before a label can be bought. */
export function missingShipFrom(settings: SiteSettings): string[] {
  const required: Array<[keyof SiteSettings, string]> = [
    ["shipFromName", "name"],
    ["shipFromStreet1", "street"],
    ["shipFromCity", "city"],
    ["shipFromState", "state"],
    ["shipFromZip", "ZIP"],
    // UPS and FedEx won't issue a label without one, and it's how a carrier
    // reaches the sender about a problem parcel.
    ["shipFromPhone", "phone"],
  ]
  return required.filter(([field]) => !String(settings[field]).trim()).map(([, label]) => label)
}

/**
 * What the customer's shipping address is missing for a label, so staff hear
 * it before rating instead of as a carrier error. US addresses only — the
 * store doesn't ship abroad.
 */
export function missingShipTo(address: OrderAddress): string[] {
  const a = obj(address)
  const missing: string[] = []
  if (![a.first_name, a.last_name].map(str).some((v) => v.trim())) missing.push("name")
  if (!str(a.address_1).trim()) missing.push("street")
  if (!str(a.city).trim()) missing.push("city")
  if (!str(a.province).trim()) missing.push("state")
  if (!/^\d{5}(-?\d{4})?$/.test(str(a.postal_code).trim())) missing.push("5-digit ZIP")
  const country = str(a.country_code).trim().toUpperCase()
  if (country && country !== "US") missing.push("US address")
  return missing
}

type OrderAddress = Record<string, unknown> | null

/**
 * Creates a shipment and returns its id and rates. The label is a 4x6 PNG,
 * which EasyPost draws at 300 dpi — the Zebra's own resolution.
 */
export async function quoteLabel(input: {
  orderCode: string
  address: OrderAddress
  parcel: Parcel
  settings: SiteSettings
}): Promise<{ shipmentId: string; rates: LabelRate[]; messages: string[] }> {
  const a = obj(input.address)
  const s = input.settings
  const shipment = obj(
    await easypost("/shipments", {
      method: "POST",
      body: {
        shipment: {
          from_address: {
            name: s.shipFromName,
            company: s.shipFromCompany,
            street1: s.shipFromStreet1,
            street2: s.shipFromStreet2,
            city: s.shipFromCity,
            state: s.shipFromState,
            zip: s.shipFromZip,
            country: "US",
            phone: s.shipFromPhone,
          },
          // No email: the carrier doesn't need it, so EasyPost isn't given it.
          to_address: {
            name: [a.first_name, a.last_name].map(str).filter(Boolean).join(" ").slice(0, 100),
            company: str(a.company).slice(0, 100),
            street1: str(a.address_1).slice(0, 100),
            street2: str(a.address_2).slice(0, 100),
            city: str(a.city).slice(0, 60),
            state: str(a.province).slice(0, 30),
            zip: str(a.postal_code).slice(0, 20),
            country: str(a.country_code).toUpperCase() || "US",
            phone: str(a.phone).slice(0, 30),
          },
          parcel: {
            length: input.parcel.lengthIn,
            width: input.parcel.widthIn,
            height: input.parcel.heightIn,
            weight: input.parcel.weightOz,
          },
          options: {
            label_format: "PNG",
            label_size: "4x6",
            // Printed on the label, so a box can be matched to its order at a
            // glance. The order code only: what's inside never goes to the carrier.
            print_custom_1: `Order ${input.orderCode}`,
          },
          reference: input.orderCode,
        },
      },
    })
  )

  return {
    shipmentId: str(shipment.id),
    rates: offeredRates(shipment.rates),
    messages: rateMessages(shipment.messages),
  }
}

export type BoughtLabel = { labelId: string; trackingNumber: string; recovered: boolean }

function boughtFrom(shipment: Record<string, unknown>): Omit<BoughtLabel, "recovered"> | null {
  const label = obj(shipment.postage_label)
  const trackingNumber = str(shipment.tracking_code).replace(/\s+/g, "").toUpperCase()
  return str(label.id) && trackingNumber ? { labelId: str(label.id), trackingNumber } : null
}

/**
 * The rate, if it is one of this shipment's, and the label if the shipment has
 * already been bought. The rate id arrives from the browser, so it is only
 * trusted once it is found on the shipment saved against the order.
 */
export async function shipmentState(
  shipmentId: string,
  rateId: string
): Promise<{ rate: LabelRate | null; bought: Omit<BoughtLabel, "recovered"> | null }> {
  const shipment = obj(await easypost(`/shipments/${encodeURIComponent(shipmentId)}`))
  return {
    rate: offeredRates(shipment.rates).find((r) => r.id === rateId) ?? null,
    bought: boughtFrom(shipment),
  }
}

/**
 * Buys the label for a rate. This is the call that spends money.
 *
 * A shipment that already carries a label — a purchase that timed out on our
 * side but went through at EasyPost — is returned as it is rather than bought
 * again, as EasyPost's docs advise.
 */
export async function buyLabel(shipmentId: string, rateId: string): Promise<BoughtLabel> {
  const { bought } = await shipmentState(shipmentId, rateId)
  if (bought) return { ...bought, recovered: true }

  const shipment = obj(
    await easypost(`/shipments/${encodeURIComponent(shipmentId)}/buy`, {
      method: "POST",
      body: { rate: { id: rateId } },
    })
  )
  const result = boughtFrom(shipment)
  if (!result) throw new EasyPostError("EasyPost buy returned no label", 502)
  return { ...result, recovered: false }
}

/** Only https links are handed on; a label host is never plain http. */
function httpsOrNull(url: string): string | null {
  return url.startsWith("https://") ? url : null
}

/** The 4x6 PNG label, for the Zebra. */
export async function labelImageUrl(shipmentId: string): Promise<string | null> {
  const shipment = obj(await easypost(`/shipments/${encodeURIComponent(shipmentId)}`))
  return httpsOrNull(str(obj(shipment.postage_label).label_url))
}

// Label files are a few tens of KB.
const LABEL_FETCH_TIMEOUT_MS = 20_000
const MAX_LABEL_BYTES = 5 * 1024 * 1024

/**
 * Downloads a label file from one of the links above. Kept in memory only:
 * it carries the customer's address, so it is never written anywhere.
 */
export async function downloadLabel(url: string): Promise<Uint8Array> {
  const response = await fetch(url, {
    cache: "no-store",
    signal: AbortSignal.timeout(LABEL_FETCH_TIMEOUT_MS),
  })
  // The link may redirect to a file store; it must still end up on https.
  if (!response.url.startsWith("https://")) throw new Error("label link left https")
  if (!response.ok) throw new Error(`label download failed (${response.status})`)
  const declared = Number(response.headers.get("content-length") ?? 0)
  if (declared > MAX_LABEL_BYTES) throw new Error("label file too large")
  const file = new Uint8Array(await response.arrayBuffer())
  if (file.byteLength === 0 || file.byteLength > MAX_LABEL_BYTES) throw new Error("label file empty or too large")
  return file
}

export type RefundStatus = "submitted" | "refunded" | "rejected"

/** Asks EasyPost to void an unused label and refund it. */
export async function refundLabel(shipmentId: string): Promise<RefundStatus> {
  try {
    const shipment = obj(
      await easypost(`/shipments/${encodeURIComponent(shipmentId)}/refund`, { method: "POST" })
    )
    const status = str(shipment.refund_status)
    return status === "submitted" || status === "refunded" ? status : "rejected"
  } catch (e) {
    // A 4xx is EasyPost declining (already scanned, too old, already refunded).
    if (e instanceof EasyPostError && e.status >= 400 && e.status < 500) return "rejected"
    throw e
  }
}

/** A tracker as read back from EasyPost with our own key. */
export async function getTracker(
  trackerId: string
): Promise<{ status: string; trackingCode: string; shipmentId: string } | null> {
  const t = obj(await easypost(`/trackers/${encodeURIComponent(trackerId)}`))
  if (!str(t.id)) return null
  return {
    status: str(t.status),
    trackingCode: str(t.tracking_code).replace(/\s+/g, "").toUpperCase(),
    shipmentId: str(t.shipment_id),
  }
}

/**
 * Checks a webhook's X-Hmac-Signature: "hmac-sha256-hex=" and the hex
 * HMAC-SHA256 of the raw body bytes, exactly as received, keyed with the NFKD-normalised secret — the
 * same check as EasyPost's own client libraries. Constant-time.
 */
export function validWebhookSignature(rawBody: Uint8Array, header: string | null, secret: string): boolean {
  if (!header) return false
  const key = Buffer.from(secret.normalize("NFKD"), "utf8")
  const expected = "hmac-sha256-hex=" + createHmac("sha256", key).update(rawBody).digest("hex")
  const a = Buffer.from(expected, "utf8")
  const b = Buffer.from(header, "utf8")
  return a.length === b.length && timingSafeEqual(a, b)
}

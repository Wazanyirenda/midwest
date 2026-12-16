import "server-only"
import type { SiteSettings } from "@/lib/settings"

/**
 * Shippo — postage labels for the admin Orders page.
 *
 * Plain fetch against the REST API rather than the SDK: four endpoints, and
 * every response is narrowed below before anything reads it. The API key is a
 * per-environment secret, so it is an env var (AGENTS.md §2). A shippo_test_
 * key buys free "SAMPLE - DO NOT MAIL" labels; a shippo_live_ key spends money.
 */

const BASE_URL = "https://api.goshippo.com"
const API_VERSION = "2018-02-08"
// Buying a label waits on the carrier, which is occasionally slow.
const TIMEOUT_MS = 25_000

/** The carriers orders.tracking_carrier accepts, keyed by Shippo's token. */
const CARRIER_BY_TOKEN = {
  usps: "usps",
  ups: "ups",
  fedex: "fedex",
  dhl_express: "dhl",
} as const
export type Carrier = (typeof CARRIER_BY_TOKEN)[keyof typeof CARRIER_BY_TOKEN]

export type Parcel = { lengthIn: number; widthIn: number; heightIn: number; weightOz: number }

export type LabelRate = {
  id: string
  carrier: Carrier
  provider: string
  service: string
  days: number | null
  amountCents: number
}

export type ShippoMessage = { text: string }

export class ShippoError extends Error {
  constructor(
    message: string,
    readonly status: number
  ) {
    super(message)
  }
}

/** Whether labels can be bought at all. Never returns the key. */
export function shippoConfigured(): boolean {
  return Boolean(process.env.SHIPPO_API_KEY)
}

async function shippo(path: string, init?: { method?: string; body?: unknown }): Promise<unknown> {
  const key = process.env.SHIPPO_API_KEY
  if (!key) throw new ShippoError("SHIPPO_API_KEY is not set", 0)

  const response = await fetch(`${BASE_URL}${path}`, {
    method: init?.method ?? "GET",
    headers: {
      Authorization: `ShippoToken ${key}`,
      "Content-Type": "application/json",
      "SHIPPO-API-VERSION": API_VERSION,
    },
    body: init?.body === undefined ? undefined : JSON.stringify(init.body),
    cache: "no-store",
    signal: AbortSignal.timeout(TIMEOUT_MS),
  })

  if (!response.ok) {
    // Shippo's error body can echo the request, addresses included, so only
    // its `detail` line is kept, and only for the server log.
    const body = (await response.json().catch(() => null)) as { detail?: unknown } | null
    const detail = typeof body?.detail === "string" ? body.detail.slice(0, 200) : ""
    throw new ShippoError(`Shippo ${path.split("/")[1]} ${response.status} ${detail}`.trim(), response.status)
  }
  return response.json()
}

function obj(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : {}
}

function str(value: unknown): string {
  return typeof value === "string" ? value : ""
}

/** Carrier-facing messages ("address not found"), safe to show staff. */
function messages(value: unknown): ShippoMessage[] {
  return (Array.isArray(value) ? value : [])
    .map((m) => ({ text: str(obj(m).text).slice(0, 300) }))
    .filter((m) => m.text)
}

/** Maps Shippo's provider name ("USPS", "DHL Express") to our carrier. */
function carrierFromProvider(provider: string): Carrier | null {
  const token = provider.trim().toLowerCase().replace(/\s+/g, "_")
  return token in CARRIER_BY_TOKEN ? CARRIER_BY_TOKEN[token as keyof typeof CARRIER_BY_TOKEN] : null
}

/** Our carrier back to Shippo's token, for tracking lookups. */
export function shippoCarrierToken(carrier: string): string | null {
  const found = Object.entries(CARRIER_BY_TOKEN).find(([, ours]) => ours === carrier)
  return found ? found[0] : null
}

/** What the owner must fill in before a label can be bought. */
export function missingShipFrom(settings: SiteSettings): string[] {
  const required: Array<[keyof SiteSettings, string]> = [
    ["shipFromName", "name"],
    ["shipFromStreet1", "street"],
    ["shipFromCity", "city"],
    ["shipFromState", "state"],
    ["shipFromZip", "ZIP"],
  ]
  return required.filter(([field]) => !String(settings[field]).trim()).map(([, label]) => label)
}

type OrderAddress = Record<string, unknown> | null

/**
 * Creates a shipment and returns its id and rates, cheapest first. Only rates
 * from carriers we can track are offered, and only in USD, since the cost is
 * stored in cents.
 */
export async function quoteLabel(input: {
  orderCode: string
  address: OrderAddress
  parcel: Parcel
  settings: SiteSettings
}): Promise<{ shipmentId: string; rates: LabelRate[]; messages: ShippoMessage[] }> {
  const a = obj(input.address)
  const s = input.settings
  const shipment = obj(
    await shippo("/shipments/", {
      method: "POST",
      body: {
        address_from: {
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
        // No email: the carrier doesn't need it, so Shippo isn't given it.
        address_to: {
          name: [a.first_name, a.last_name].map(str).filter(Boolean).join(" ").slice(0, 100),
          company: str(a.company).slice(0, 100),
          street1: str(a.address_1).slice(0, 100),
          street2: str(a.address_2).slice(0, 100),
          city: str(a.city).slice(0, 60),
          state: str(a.province).slice(0, 30),
          zip: str(a.postal_code).slice(0, 20),
          country: str(a.country_code) || "US",
          phone: str(a.phone).slice(0, 30),
        },
        parcels: [
          {
            length: String(input.parcel.lengthIn),
            width: String(input.parcel.widthIn),
            height: String(input.parcel.heightIn),
            distance_unit: "in",
            weight: String(input.parcel.weightOz),
            mass_unit: "oz",
          },
        ],
        // Order code only: what's inside never goes to the carrier.
        metadata: input.orderCode,
        async: false,
      },
    })
  )

  return {
    shipmentId: str(shipment.object_id),
    rates: offeredRates(shipment.rates),
    messages: messages(shipment.messages),
  }
}

function offeredRates(raw: unknown): LabelRate[] {
  const rates: LabelRate[] = []
  for (const item of Array.isArray(raw) ? raw : []) {
    const r = obj(item)
    const carrier = carrierFromProvider(str(r.provider))
    const amount = Number.parseFloat(str(r.amount))
    const currency = str(r.currency) || "USD"
    if (!carrier || !str(r.object_id) || !Number.isFinite(amount) || currency !== "USD") continue
    rates.push({
      id: str(r.object_id),
      carrier,
      provider: str(r.provider),
      service: str(obj(r.servicelevel).name).slice(0, 80) || "Unknown service",
      days: typeof r.estimated_days === "number" ? r.estimated_days : null,
      amountCents: Math.round(amount * 100),
    })
  }
  return rates.sort((x, y) => x.amountCents - y.amountCents)
}

/**
 * The rate, if it is one of this shipment's. The rate id arrives from the
 * browser, so it is only trusted once it is found on the shipment saved
 * against the order — never looked up on its own.
 */
export async function shipmentRate(shipmentId: string, rateId: string): Promise<LabelRate | null> {
  const shipment = obj(await shippo(`/shipments/${encodeURIComponent(shipmentId)}`))
  return offeredRates(shipment.rates).find((r) => r.id === rateId) ?? null
}

export type BoughtLabel =
  | { ok: true; transactionId: string; trackingNumber: string }
  | { ok: false; messages: ShippoMessage[] }

/** Buys the label for a rate. This is the call that spends money. */
export async function buyLabel(input: {
  rateId: string
  orderCode: string
  format: SiteSettings["shippoLabelFormat"]
}): Promise<BoughtLabel> {
  const t = obj(
    await shippo("/transactions/", {
      method: "POST",
      body: { rate: input.rateId, label_file_type: input.format, metadata: input.orderCode, async: false },
    })
  )
  const trackingNumber = str(t.tracking_number).replace(/\s+/g, "").toUpperCase()
  if (str(t.status) !== "SUCCESS" || !str(t.object_id) || !trackingNumber) {
    return { ok: false, messages: messages(t.messages) }
  }
  return { ok: true, transactionId: str(t.object_id), trackingNumber }
}

/**
 * A fresh signed link to the label file. Shippo issues a new expiring URL on
 * every read, which is why only the transaction id is stored.
 */
export async function labelUrl(transactionId: string): Promise<string | null> {
  const t = obj(await shippo(`/transactions/${encodeURIComponent(transactionId)}`))
  const url = str(t.label_url)
  return url.startsWith("https://") ? url : null
}

export type RefundStatus = "QUEUED" | "PENDING" | "SUCCESS" | "ERROR"

/** Asks Shippo to void an unused label and refund it. */
export async function refundLabel(transactionId: string): Promise<RefundStatus> {
  const r = obj(await shippo("/refunds/", { method: "POST", body: { transaction: transactionId, async: false } }))
  const status = str(r.status)
  return status === "QUEUED" || status === "PENDING" || status === "SUCCESS" ? status : "ERROR"
}

/**
 * The carrier's current status for a tracking number, read from Shippo with
 * our own key. The tracking webhook acts on this, never on its own body.
 */
export async function trackingStatus(carrier: string, trackingNumber: string): Promise<string | null> {
  const token = shippoCarrierToken(carrier)
  if (!token) return null
  const t = obj(
    await shippo(`/tracks/${encodeURIComponent(token)}/${encodeURIComponent(trackingNumber)}`)
  )
  return str(obj(t.tracking_status).status) || null
}

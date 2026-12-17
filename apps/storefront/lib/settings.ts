import "server-only"
import { cache } from "react"
import { supabaseAdmin } from "@/lib/supabase/admin"

export type SiteSettings = {
  showPaymentBadges: boolean
  showApplePayBadge: boolean
  showAmazonPayBadge: boolean
  hideOutOfStock: boolean
  /** Whether cart and checkout lines state how many units are left. */
  showStockCounts: boolean
  /** Remaining units at or below which that count reads as urgent. 0 = never. */
  lowStockThreshold: number
  showAnnouncement: boolean
  announcementText: string
  showDisclaimerStrip: boolean
  disclaimerBody: string
  showCookieBanner: boolean
  /** Owner-editable email copy. The HTML shell stays in code. */
  emailWelcomeSubject: string
  emailWelcomeHeading: string
  emailWelcomeBody: string
  emailOrderConfirmationSubject: string
  emailOrderConfirmationHeading: string
  emailOrderConfirmationBody: string
  emailOrderShippedSubject: string
  emailOrderShippedHeading: string
  emailOrderShippedBody: string
  emailAbandonedCartSubject: string
  emailAbandonedCartHeading: string
  emailAbandonedCartBody: string
  abandonedCartEmails: boolean
  marketingEmails: boolean
  abandonedCartDelayHours: number
  abandonedCartWindowHours: number
  businessPostalAddress: string
  /** Which configured transport bulk mail uses. Never holds a credential. */
  marketingTransport: "same" | "resend"
  marketingDailyCap: number
  cardPaymentsEnabled: boolean
  cryptoPaymentsEnabled: boolean
  cryptoTolerancePercent: number
  autoPrintOrderLabels: boolean
  printLabelCopies: number
  /** Zebra serial number, for cloud printing via Zebra Data Services. */
  labelPrinterSerial: string
  /** Printer's LAN address, read by the local print agent. */
  labelPrinterHost: string
  /** Queue the A4 receipt for the shop's office printer when an order is paid. */
  autoPrintOrderReceipts: boolean
  /** Printed in the FROM block of shipping labels, one line per line. */
  returnAddress: string
  /** Where receipt-printing problems are emailed. Empty = no alerts. */
  printAlertEmail: string
  /** Pay-by-hand crypto checkout: customer sends coins, staff approve. */
  manualPaymentsEnabled: boolean
  /** Wallet addresses. A coin is offered only once its address is set. */
  paymentAddressBtc: string
  paymentAddressUsdt: string
  paymentNetworkUsdt: string
  paymentAddressUsdc: string
  paymentNetworkUsdc: string
  /** How long a quoted BTC amount stays valid before it must be re-priced. */
  btcQuoteMinutes: number
  /** Unpaid orders with no payment submitted are canceled after this long. */
  unpaidOrderCancelHours: number
  /** Comma-separated. New orders, submitted payments and receipt copies. */
  orderAlertEmails: string
  emailOrderReceivedSubject: string
  emailOrderReceivedHeading: string
  emailOrderReceivedBody: string
  /** Buy postage labels through EasyPost from the Orders page. */
  postageLabelsEnabled: boolean
  /** Send each postage label to the Zebra as soon as it is bought. */
  autoPrintPostageLabels: boolean
  /** The sender printed on postage labels. */
  shipFromName: string
  shipFromCompany: string
  shipFromStreet1: string
  shipFromStreet2: string
  shipFromCity: string
  shipFromState: string
  shipFromZip: string
  shipFromPhone: string
  /** Starting box for each label; staff confirm it per order. */
  parcelLengthIn: number
  parcelWidthIn: number
  parcelHeightIn: number
  parcelWeightOz: number
}

const DEFAULT_DISCLAIMER = `All products sold by Midwestern Peptides are intended strictly for laboratory research use. They are not designed or approved for human or animal consumption, and must not be used for any diagnostic, therapeutic, or medical application.

Midwestern Peptides does not provide instructions relating to preparation, reconstitution, administration, dosage, or any form of usage.

No product sold on this site is a drug, dietary supplement, or medical device, and none has been evaluated by the Food and Drug Administration for safety or efficacy.

All items are labeled "For Research Use Only — Not for Human or Veterinary Use."

By purchasing, you confirm that you are at least 21 years of age, that you are acquiring these materials for lawful research purposes, and that you are qualified to handle them safely. Any misuse, diversion, or resale for human consumption is prohibited and may violate federal, state, or international law.`

/**
 * Mirrors the seeded rows in 20260901000016_site_settings.sql. These apply when
 * a row is missing or the table can't be read, so a settings outage renders a
 * normal storefront rather than an error — and every default is the
 * conservative choice (nothing promised that isn't verified working).
 */
export const DEFAULT_SETTINGS: SiteSettings = {
  showPaymentBadges: true,
  showApplePayBadge: false,
  showAmazonPayBadge: false,
  hideOutOfStock: false,
  // Mirror the seeded rows in 20261006000031 and 20261006000030. The count is
  // read live from inventory, so it states a fact rather than promising
  // anything; the threshold only decides when it reads as urgent.
  showStockCounts: true,
  lowStockThreshold: 10,
  showAnnouncement: false,
  announcementText: "",
  showDisclaimerStrip: true,
  // Mirrors the seeded row in 20260901000021. A settings outage must still
  // render a complete research-use notice, never an empty one.
  disclaimerBody: DEFAULT_DISCLAIMER,
  // On by default: without the banner nobody can consent, so analytics never
  // loads. A settings outage must not silently start tracking either.
  showCookieBanner: true,
  // Mirror the seeded rows in 20260908000029_email_templates.sql.
  emailWelcomeSubject: "Welcome to Midwestern Peptides",
  emailWelcomeHeading: "Your account is ready",
  emailWelcomeBody: "Thanks for creating an account. You can now track orders, save addresses, and request a certificate of analysis for any lot you buy.\n\nWe never send your password by email. If you ever need to change it, use the reset link on the sign-in page.",
  emailOrderConfirmationSubject: "Order {{order_number}} confirmed",
  emailOrderConfirmationHeading: "Order {{order_number}} confirmed",
  emailOrderConfirmationBody: "Thanks for your order. We have received it and will start preparing it right away, and you will get another email with tracking once it ships.\n\nYour receipt is attached to this email as a PDF.",
  emailOrderShippedSubject: "Your order {{order_number}} is on its way",
  emailOrderShippedHeading: "Your order has shipped",
  emailOrderShippedBody: "Good news - your order is on its way. Tracking details are below where available.",
  emailAbandonedCartSubject: "You left something in your cart",
  emailAbandonedCartHeading: "Still thinking it over?",
  emailAbandonedCartBody: "Your cart is still saved. Stock moves quickly on popular compounds, so we wanted to let you know before it sells out.",
  // Both default off: no marketing goes out until you deliberately enable it.
  abandonedCartEmails: false,
  marketingEmails: false,
  abandonedCartDelayHours: 1,
  abandonedCartWindowHours: 48,
  // Empty blocks campaign sends: CAN-SPAM requires a real postal address, and
  // inventing one would be worse than refusing to send.
  businessPostalAddress: "",
  marketingTransport: "same",
  marketingDailyCap: 200,
  // Card is off by default: Stripe's Restricted Businesses policy prohibits
  // peptides, and processing them gets the account closed with a 90-180 day
  // fund hold. Do not enable until a processor that permits this category is in
  // place. Crypto is off until BTCPay Server is configured.
  cardPaymentsEnabled: false,
  cryptoPaymentsEnabled: false,
  cryptoTolerancePercent: 2,
  // Off until the printer is confirmed working: a settings outage must not
  // start firing labels at a printer nobody is watching.
  autoPrintOrderLabels: false,
  printLabelCopies: 1,
  labelPrinterSerial: "",
  labelPrinterHost: "",
  // Mirror the seeded rows in 20261124000038_print_receipts.sql. An empty
  // return address leaves the label's FROM block out rather than inventing one.
  autoPrintOrderReceipts: false,
  returnAddress: "",
  printAlertEmail: "",
  // Mirror the seeded rows in 20261110000035_manual_crypto_payments.sql. Off
  // with no addresses, so a settings outage can never show a customer a
  // wallet to pay into.
  manualPaymentsEnabled: false,
  paymentAddressBtc: "",
  paymentAddressUsdt: "",
  paymentNetworkUsdt: "ethereum",
  paymentAddressUsdc: "",
  paymentNetworkUsdc: "ethereum",
  btcQuoteMinutes: 60,
  unpaidOrderCancelHours: 48,
  orderAlertEmails: "orders@midwesternpeptides.com, support@midwesternpeptides.com",
  emailOrderReceivedSubject: "Order {{order_number}} received - payment instructions",
  emailOrderReceivedHeading: "Thanks - here's how to pay",
  emailOrderReceivedBody: "We have received order {{order_number}}. To complete it, send the exact amount below to our wallet.\n\nOnce you have paid, open your order and paste your transaction ID so we can match the payment to your order. We check payments by hand and will email you as soon as yours is approved.\n\nUnpaid orders are canceled automatically after {{cancel_hours}} hours.",
  // Mirror the seeded rows in 20261215000040_shippo_labels.sql and 20261218000041_easypost_labels.sql. Off with no
  // sender, so no label can be bought until the owner has set both.
  postageLabelsEnabled: false,
  // Mirrors 20261218000041_easypost_labels.sql. On: it only acts once labels
  // are being bought and a printer is set up, and the owner asked for it.
  autoPrintPostageLabels: true,
  shipFromName: "",
  shipFromCompany: "",
  shipFromStreet1: "",
  shipFromStreet2: "",
  shipFromCity: "",
  shipFromState: "",
  shipFromZip: "",
  shipFromPhone: "",
  parcelLengthIn: 6,
  parcelWidthIn: 4,
  parcelHeightIn: 2,
  parcelWeightOz: 4,
}

/** DB key ↔ camelCase field. The DB key is the stable name. */
export const SETTING_KEYS: Record<keyof SiteSettings, string> = {
  showPaymentBadges: "show_payment_badges",
  showApplePayBadge: "show_apple_pay_badge",
  showAmazonPayBadge: "show_amazon_pay_badge",
  hideOutOfStock: "hide_out_of_stock",
  showStockCounts: "show_stock_counts",
  lowStockThreshold: "low_stock_threshold",
  showAnnouncement: "show_announcement",
  announcementText: "announcement_text",
  showDisclaimerStrip: "show_disclaimer_strip",
  disclaimerBody: "disclaimer_body",
  showCookieBanner: "show_cookie_banner",
  emailWelcomeSubject: "email_welcome_subject",
  emailWelcomeHeading: "email_welcome_heading",
  emailWelcomeBody: "email_welcome_body",
  emailOrderConfirmationSubject: "email_order_confirmation_subject",
  emailOrderConfirmationHeading: "email_order_confirmation_heading",
  emailOrderConfirmationBody: "email_order_confirmation_body",
  emailOrderShippedSubject: "email_order_shipped_subject",
  emailOrderShippedHeading: "email_order_shipped_heading",
  emailOrderShippedBody: "email_order_shipped_body",
  emailAbandonedCartSubject: "email_abandoned_cart_subject",
  emailAbandonedCartHeading: "email_abandoned_cart_heading",
  emailAbandonedCartBody: "email_abandoned_cart_body",
  abandonedCartEmails: "abandoned_cart_emails",
  marketingEmails: "marketing_emails",
  abandonedCartDelayHours: "abandoned_cart_delay_hours",
  abandonedCartWindowHours: "abandoned_cart_window_hours",
  businessPostalAddress: "business_postal_address",
  marketingTransport: "marketing_transport",
  marketingDailyCap: "marketing_daily_cap",
  cardPaymentsEnabled: "card_payments_enabled",
  cryptoPaymentsEnabled: "crypto_payments_enabled",
  cryptoTolerancePercent: "crypto_tolerance_percent",
  autoPrintOrderLabels: "auto_print_order_labels",
  printLabelCopies: "print_label_copies",
  labelPrinterSerial: "label_printer_serial",
  labelPrinterHost: "label_printer_host",
  autoPrintOrderReceipts: "auto_print_order_receipts",
  returnAddress: "return_address",
  printAlertEmail: "print_alert_email",
  manualPaymentsEnabled: "manual_payments_enabled",
  paymentAddressBtc: "payment_address_btc",
  paymentAddressUsdt: "payment_address_usdt",
  paymentNetworkUsdt: "payment_network_usdt",
  paymentAddressUsdc: "payment_address_usdc",
  paymentNetworkUsdc: "payment_network_usdc",
  btcQuoteMinutes: "btc_quote_minutes",
  unpaidOrderCancelHours: "unpaid_order_cancel_hours",
  orderAlertEmails: "order_alert_emails",
  emailOrderReceivedSubject: "email_order_received_subject",
  emailOrderReceivedHeading: "email_order_received_heading",
  emailOrderReceivedBody: "email_order_received_body",
  postageLabelsEnabled: "postage_labels_enabled",
  autoPrintPostageLabels: "auto_print_postage_labels",
  shipFromName: "ship_from_name",
  shipFromCompany: "ship_from_company",
  shipFromStreet1: "ship_from_street1",
  shipFromStreet2: "ship_from_street2",
  shipFromCity: "ship_from_city",
  shipFromState: "ship_from_state",
  shipFromZip: "ship_from_zip",
  shipFromPhone: "ship_from_phone",
  parcelLengthIn: "parcel_length_in",
  parcelWidthIn: "parcel_width_in",
  parcelHeightIn: "parcel_height_in",
  parcelWeightOz: "parcel_weight_oz",
}

/**
 * Deduped per request via React cache(), so several components can ask for
 * settings without each one hitting the database.
 */
export const getSiteSettings = cache(async (): Promise<SiteSettings> => {
  const { data, error } = await supabaseAdmin.from("site_settings").select("key,value")

  if (error || !data) {
    if (error) console.error("[settings] falling back to defaults:", error.message)
    return DEFAULT_SETTINGS
  }

  const byKey = new Map(data.map((row) => [row.key, row.value]))
  const resolved = { ...DEFAULT_SETTINGS }

  for (const [field, key] of Object.entries(SETTING_KEYS) as Array<
    [keyof SiteSettings, string]
  >) {
    if (!byKey.has(key)) continue
    const raw = byKey.get(key)
    // Only take a stored value when its type matches the default's, so a
    // malformed row can't turn a boolean flag into a string.
    if (typeof raw === typeof DEFAULT_SETTINGS[field]) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ;(resolved as any)[field] = raw
    }
  }

  return resolved
})

import "server-only"
import { PDFDocument, degrees } from "pdf-lib"
import { downloadLabel, labelImageUrl } from "@/lib/easypost"

// A 4x6 page in PDF points (72 per inch), portrait like the Zebra's stock.
const PAGE_W = 288
const PAGE_H = 432

/**
 * The carrier's label as a PDF exactly 4x6 inches, one page, nothing else on
 * it — so "actual size" in any print dialog fills the label.
 *
 * Built from EasyPost's 300 dpi image (the same one the Zebra prints) rather
 * than EasyPost's own PDF, which puts the 4x6 label in the corner of a larger
 * page. The image is embedded as it is, never resampled, so the barcode keeps
 * every dot.
 */
export async function postageLabelPdf(shipmentId: string): Promise<Uint8Array> {
  const url = await labelImageUrl(shipmentId)
  if (!url) throw new Error("EasyPost returned no label link")
  const png = await downloadLabel(url)

  const doc = await PDFDocument.create()
  doc.setTitle("Postage label")
  doc.setProducer("Midwestern Peptides")
  const page = doc.addPage([PAGE_W, PAGE_H])
  const image = await doc.embedPng(png)

  if (image.width > image.height) {
    // A landscape label is turned a quarter clockwise to fill the portrait page.
    page.drawImage(image, { x: 0, y: PAGE_H, width: PAGE_H, height: PAGE_W, rotate: degrees(-90) })
  } else {
    page.drawImage(image, { x: 0, y: 0, width: PAGE_W, height: PAGE_H })
  }
  return doc.save()
}

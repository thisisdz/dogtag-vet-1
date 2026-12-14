import "server-only";
import PDFDocument from "pdfkit";
import QRCode from "qrcode";
import {fetchLogoBuffer, PDF_COLOR} from "@/lib/payments/pdf";
import {formatIsoCalendarDate, type RecordValidity} from "@/lib/records/validity";

/** LETTER with 50pt margins - the same geometry as the invoice PDF (`lib/payments/pdf.ts`), whose
 * `PAGE` comment explains why every block below positions itself explicitly. */
const PAGE = {left: 50, right: 562, width: 512};
const LOGO_SIZE = 48;
const LOGO_GAP = 12;
const QR_SIZE = 110;
const LABEL_WIDTH = 150;

/**
 * Everything printed on a vaccination certificate, already resolved by the caller
 * (`lib/records/certificate.ts`) - this module does no database or chain reads, so a test can
 * render any combination directly.
 */
export interface CertificatePdfInput {
  clinic: {name: string; addressLines: string[]; contactEmail?: string; phone?: string; domain?: string; logoUrl?: string};
  /** The record's `authorizedVet` leaf - the practitioner's name and accreditation number. */
  vet?: string;
  pet: {name: string; species?: string; breed?: string; microchip?: string};
  owner?: {name: string};
  vaccine: {
    targetDisease: string;
    productName: string;
    manufacturer: string;
    lotNumber: string;
    vaccinationDate: string;
    validFrom: string;
    validUntil: string;
    nextDueDate?: string;
  };
  dogTagId: string;
  recordId: string;
  chain: {chainId?: number; contract?: string; txHash?: string; blockNumber?: number};
  /** The record's anchored Merkle root. Written into the PDF's Keywords as
   * `dogtag-record-root:<root>` so a groomer's portal can match a shared PDF to the chain-verified
   * record it came with (docs/GROOM-PORTAL.md). Optional; nothing is printed on the page. */
  recordRoot?: string;
  /** The public check page (`/c/<code>`) the QR opens. */
  checkUrl: string;
  /** Printed as a banner when it is anything but `valid`, so a reprint of a revoked or expired
   * record can never pass for a current one. */
  validity: RecordValidity;
}

const VALIDITY_BANNER: Partial<Record<RecordValidity, string>> = {
  revoked: "REVOKED - this record is no longer valid",
  expired: "EXPIRED - the validity period has ended",
  not_yet_valid: "NOT YET VALID - the validity period has not started",
  pending: "NOT ISSUED - this record is not confirmed on chain",
};

function resetX(doc: PDFKit.PDFDocument): void {
  doc.x = PAGE.left;
}

function sectionHeading(doc: PDFKit.PDFDocument, title: string): void {
  doc.moveDown(0.8);
  resetX(doc);
  doc.fillColor(PDF_COLOR.ink).fontSize(11).font("Helvetica-Bold").text(title, {width: PAGE.width});
  doc.moveTo(PAGE.left, doc.y + 2).lineTo(PAGE.right, doc.y + 2).strokeColor(PDF_COLOR.border).stroke();
  doc.y += 6;
  resetX(doc);
}

/** One label/value row; the value column wraps (long hashes and DogTag IDs) and the next row starts
 * below whichever column ran longer. `mono` prints identifiers in Courier so they read unambiguously. */
function row(doc: PDFKit.PDFDocument, label: string, value: string, opts: {mono?: boolean; width?: number} = {}): void {
  const width = opts.width ?? PAGE.width;
  const valueWidth = width - LABEL_WIDTH;
  const y = doc.y;
  doc.fillColor(PDF_COLOR.inkMuted).fontSize(9).font("Helvetica").text(label, PAGE.left, y, {width: LABEL_WIDTH - 8});
  const labelBottom = doc.y;
  doc.fillColor(PDF_COLOR.ink).fontSize(opts.mono ? 8.5 : 10).font(opts.mono ? "Courier" : "Helvetica");
  doc.text(value, PAGE.left + LABEL_WIDTH, y, {width: valueWidth});
  doc.y = Math.max(labelBottom, doc.y) + 3;
  resetX(doc);
}

/**
 * Renders the vaccination certificate: clinic header, pet and owner, the vaccine, the certifying
 * veterinarian, and the on-chain anchor (DogTag ID, record ID, issuer contract, transaction) with a
 * QR to the public check page - which, unlike this paper, always shows the record's CURRENT status.
 */
export async function generateCertificatePdf(input: CertificatePdfInput): Promise<Buffer> {
  const {clinic, vaccine, chain} = input;
  const [qrPng, logo] = await Promise.all([
    QRCode.toBuffer(input.checkUrl, {margin: 1, width: 240, color: {dark: PDF_COLOR.ink, light: "#FFFFFF"}}),
    clinic.logoUrl ? fetchLogoBuffer(clinic.logoUrl) : Promise.resolve(null),
  ]);

  const doc = new PDFDocument({
    size: "LETTER",
    margin: 50,
    info: {
      Title: `Vaccination certificate - ${input.pet.name}`,
      Author: clinic.name,
      Subject: vaccine.targetDisease,
      ...(input.recordRoot ? {Keywords: `dogtag-record-root:${input.recordRoot.toLowerCase()}`} : {}),
    },
  });
  const chunks: Buffer[] = [];
  doc.on("data", (chunk: Buffer) => chunks.push(chunk));
  const done = new Promise<Buffer>((resolve) => doc.on("end", () => resolve(Buffer.concat(chunks))));

  // Header: the issuing clinic.
  const headerTop = doc.y;
  const textX = logo ? PAGE.left + LOGO_SIZE + LOGO_GAP : PAGE.left;
  const textWidth = PAGE.width - (textX - PAGE.left);
  if (logo) {
    try {
      doc.image(logo, PAGE.left, headerTop, {fit: [LOGO_SIZE, LOGO_SIZE]});
    } catch {
      // A malformed image never blocks the certificate - see the invoice PDF's identical fallback.
    }
  }
  doc.fillColor(PDF_COLOR.ink).fontSize(18).font("Helvetica-Bold").text(clinic.name, textX, headerTop, {width: textWidth});
  const contact = [...clinic.addressLines, [clinic.phone, clinic.contactEmail, clinic.domain].filter(Boolean).join("  ·  ")].filter(Boolean);
  for (const line of contact) {
    doc.x = textX;
    doc.fillColor(PDF_COLOR.inkMuted).fontSize(9).font("Helvetica").text(line, {width: textWidth});
  }
  doc.y = Math.max(doc.y, headerTop + LOGO_SIZE);
  doc.moveDown(1.2);
  resetX(doc);

  doc.fillColor(PDF_COLOR.brand).fontSize(9).font("Helvetica-Bold").text("VACCINATION CERTIFICATE", {width: PAGE.width, characterSpacing: 1.2});
  resetX(doc);
  doc.fillColor(PDF_COLOR.ink).fontSize(20).font("Helvetica-Bold").text(`${vaccine.targetDisease} - ${input.pet.name}`, {width: PAGE.width});
  resetX(doc);

  const banner = VALIDITY_BANNER[input.validity];
  if (banner) {
    doc.moveDown(0.5);
    resetX(doc);
    const y = doc.y;
    doc.rect(PAGE.left, y, PAGE.width, 24).fillColor(PDF_COLOR.brand).fill();
    doc.fillColor("#FFFFFF").fontSize(11).font("Helvetica-Bold").text(banner, PAGE.left + 10, y + 7, {width: PAGE.width - 20});
    doc.y = y + 30;
    resetX(doc);
  }

  sectionHeading(doc, "Patient");
  row(doc, "Name", input.pet.name);
  const kind = [input.pet.species, input.pet.breed].filter(Boolean).join(", ");
  if (kind) row(doc, "Species / breed", kind);
  if (input.pet.microchip) row(doc, "Microchip", input.pet.microchip, {mono: true});
  if (input.owner) row(doc, "Owner", input.owner.name);

  sectionHeading(doc, "Vaccine");
  row(doc, "Product", vaccine.productName);
  row(doc, "Manufacturer", vaccine.manufacturer);
  row(doc, "Lot / batch", vaccine.lotNumber, {mono: true});
  row(doc, "Given", formatIsoCalendarDate(vaccine.vaccinationDate));
  row(doc, "Valid", `${formatIsoCalendarDate(vaccine.validFrom)} to ${formatIsoCalendarDate(vaccine.validUntil)}`);
  if (vaccine.nextDueDate) row(doc, "Next due", formatIsoCalendarDate(vaccine.nextDueDate));

  sectionHeading(doc, "Certified by");
  row(doc, "Veterinarian", input.vet ?? "Not recorded");
  row(doc, "Clinic", clinic.name);

  // The on-chain anchor, with the QR to its right.
  sectionHeading(doc, "On-chain record");
  const anchorTop = doc.y;
  const anchorWidth = PAGE.width - QR_SIZE - 16;
  row(doc, "DogTag ID", input.dogTagId, {mono: true, width: anchorWidth});
  row(doc, "Record ID", input.recordId, {mono: true, width: anchorWidth});
  if (chain.contract) row(doc, "Issuer contract", chain.contract, {mono: true, width: anchorWidth});
  if (chain.txHash) row(doc, "Transaction", chain.txHash, {mono: true, width: anchorWidth});
  const network = [chain.chainId ? `ROAX (chain ${chain.chainId})` : "ROAX", chain.blockNumber != null ? `block ${chain.blockNumber}` : ""].filter(Boolean).join(", ");
  row(doc, "Network", network, {width: anchorWidth});
  const anchorBottom = doc.y;

  const qrX = PAGE.right - QR_SIZE;
  doc.image(qrPng, qrX, anchorTop, {width: QR_SIZE, height: QR_SIZE});
  doc.fillColor(PDF_COLOR.inkMuted).fontSize(8).font("Helvetica").text("Scan to check this certificate", qrX, anchorTop + QR_SIZE + 4, {
    width: QR_SIZE,
    align: "center",
  });
  doc.y = Math.max(anchorBottom, doc.y) + 10;
  resetX(doc);

  doc.fillColor(PDF_COLOR.inkMuted).fontSize(8).font("Helvetica");
  doc.text(
    `This certificate copies a vaccination record ${clinic.name} anchored on the ROAX blockchain. The paper can't change when ` +
      `the record does: scan the QR code or open ${input.checkUrl} to see whether it is still valid.`,
    {width: PAGE.width},
  );

  doc.end();
  return done;
}

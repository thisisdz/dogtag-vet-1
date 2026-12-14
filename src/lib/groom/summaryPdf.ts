import {PDFDocument, StandardFonts, rgb, type PDFFont, type PDFPage} from "pdf-lib";
import {FILE_CHECK_LABEL, VACCINE_RESULT_LABEL, type AnalyzedFile, type AnalyzedVaccine} from "@/lib/groom/analyze";

/**
 * The "Vaccination check" summary sheet a groomer can download or print - generated in the
 * groomer's browser from the opened packet (never on the server). Isomorphic (pdf-lib).
 */

export interface SummaryInput {
  groomerName: string;
  petName: string;
  breed?: string;
  ownerName?: string;
  appointment?: string;
  receivedAt: string;
  checkedAt: string;
  vaccines: AnalyzedVaccine[];
  files: Pick<AnalyzedFile, "name" | "check" | "sha256">[];
}

const INK = rgb(0.11, 0.11, 0.13);
const MUTED = rgb(0.4, 0.4, 0.44);
const OK = rgb(0.06, 0.45, 0.24);
const BAD = rgb(0.72, 0.11, 0.11);
const WARN = rgb(0.6, 0.38, 0.02);

/** Standard PDF fonts only carry WinAnsi; replace anything else so drawing never throws. */
function clean(text: string): string {
  return text
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[–—]/g, "-")
    .replace(/[^\x20-\x7E\xA0-\xFF]/g, "?");
}

function resultColor(result: AnalyzedVaccine["result"]) {
  if (result === "valid") return OK;
  if (result === "not_verified" || result === "revoked" || result === "expired") return BAD;
  return WARN;
}

export async function buildSummaryPdf(input: SummaryInput): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  doc.setTitle(clean(`Vaccination check - ${input.petName}`));
  doc.setAuthor(clean(input.groomerName));
  doc.setCreator("DogTag Groom");
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);

  let page: PDFPage = doc.addPage([612, 792]);
  let y = 742;
  const left = 54;
  const width = 504;

  const ensure = (needed: number) => {
    if (y - needed < 54) {
      page = doc.addPage([612, 792]);
      y = 742;
    }
  };
  const text = (value: string, opts: {size?: number; f?: PDFFont; color?: ReturnType<typeof rgb>; x?: number} = {}) => {
    const size = opts.size ?? 10;
    const f = opts.f ?? font;
    // Wrap to the page width.
    const words = clean(value).split(/\s+/);
    let line = "";
    const lines: string[] = [];
    const maxWidth = width - ((opts.x ?? left) - left);
    for (const word of words) {
      const next = line ? `${line} ${word}` : word;
      if (f.widthOfTextAtSize(next, size) > maxWidth && line) {
        lines.push(line);
        line = word;
      } else {
        line = next;
      }
    }
    if (line) lines.push(line);
    for (const l of lines) {
      ensure(size + 4);
      page.drawText(l, {x: opts.x ?? left, y, size, font: f, color: opts.color ?? INK});
      y -= size + 4;
    }
  };

  text("Vaccination check", {size: 20, f: bold});
  text(`Prepared by ${input.groomerName} with DogTag Groom`, {color: MUTED});
  y -= 10;

  const rows: [string, string | undefined][] = [
    ["Pet", input.breed ? `${input.petName} (${input.breed})` : input.petName],
    ["Owner", input.ownerName],
    ["Appointment", input.appointment],
    ["Received", input.receivedAt],
    ["Checked against the DogTag chain", input.checkedAt],
  ];
  for (const [label, value] of rows) {
    if (!value) continue;
    ensure(16);
    page.drawText(clean(label), {x: left, y, size: 10, font: bold, color: MUTED});
    page.drawText(clean(value), {x: left + 190, y, size: 10, font});
    y -= 16;
  }

  y -= 12;
  text("Vaccination records", {size: 13, f: bold});
  if (input.vaccines.length === 0) text("The owner sent no DogTag vaccination records.", {color: MUTED});
  for (const v of input.vaccines) {
    ensure(48);
    y -= 4;
    page.drawText(clean(v.name), {x: left, y, size: 11, font: bold});
    const label = VACCINE_RESULT_LABEL[v.result];
    page.drawText(clean(label), {x: left + width - bold.widthOfTextAtSize(clean(label), 11), y, size: 11, font: bold, color: resultColor(v.result)});
    y -= 15;
    const details = [
      v.product && `Product: ${v.product}`,
      v.vaccinationDate && `Given: ${v.vaccinationDate}`,
      (v.validFrom || v.validUntil) && `Valid: ${v.validFrom ?? "?"} to ${v.validUntil ?? "?"}`,
      v.issuer && `Issued by: ${v.issuer}`,
    ].filter(Boolean) as string[];
    if (details.length) text(details.join("   "), {size: 9, color: MUTED});
    if (v.reason) text(v.reason, {size: 9, color: BAD});
  }

  y -= 12;
  text("Documents received", {size: 13, f: bold});
  if (input.files.length === 0) text("The owner sent no PDF documents.", {color: MUTED});
  for (const f of input.files) {
    text(`${f.name} - ${FILE_CHECK_LABEL[f.check]}`, {size: 10, color: f.check === "hash_mismatch" ? BAD : INK});
    text(`SHA-256 ${f.sha256}`, {size: 7, color: MUTED});
  }

  y -= 14;
  text(
    "\"Valid\" means the record was issued on the DogTag (ROAX) chain by the vet it names, has not been revoked, and is inside its validity dates on the day it was checked. \"Owner-uploaded\" documents were supplied by the pet's owner and could not be matched to a chain record.",
    {size: 8, color: MUTED},
  );

  return doc.save();
}

/** The record root embedded in a DogTag certificate PDF's Keywords, if any. */
export async function readPdfKeywords(bytes: Uint8Array): Promise<string | null> {
  try {
    const pdf = await PDFDocument.load(bytes, {ignoreEncryption: true, updateMetadata: false});
    return pdf.getKeywords() ?? null;
  } catch {
    return null;
  }
}

/**
 * Plays the DogTag app against a groom deployment, exactly as docs/GROOM-APP-API.md describes:
 * read the groomer's services and open slots, book the first open slot, then seal vaccination
 * records + PDFs to the groomer's records key and upload them. Use it to test a groom portal before
 * the app update ships, or as a reference while building the app side.
 *
 *   pnpm exec tsx scripts/groom-simulate-app.ts <baseUrl> [--pdf file.pdf ...] [--record artifact.json ...]
 *       [--email owner@example.com] [--pet Rex] [--owner "Jordan Alvarez"]
 *
 * With no --pdf, it attaches a generated one-page sample PDF. --record takes a DogTag
 * RecordArtifact JSON (what a vet claim link gives the app). Books a REAL appointment: use a test
 * deployment, or cancel the booking afterwards.
 */
import {readFileSync} from "node:fs";
import {basename} from "node:path";
import {PDFDocument, StandardFonts} from "pdf-lib";
import {createEnvelope, fromBase64, sealPayload, sha256Hex, toBase64} from "../src/lib/groom/packetCrypto";

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
}
function args(name: string): string[] {
  return process.argv.flatMap((v, i, all) => (v === `--${name}` && all[i + 1] ? [all[i + 1]!] : []));
}

async function json<T>(res: Response): Promise<T> {
  const body = await res.json().catch(() => null);
  if (!res.ok) throw new Error(`${res.url} -> ${res.status} ${JSON.stringify(body)}`);
  return body as T;
}

async function samplePdf(pet: string): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([612, 792]);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  page.drawText(`Sample vaccination certificate for ${pet}`, {x: 72, y: 700, size: 16, font});
  page.drawText("Rabies - given 2026-09-01 - valid until 2027-09-01 (test document)", {x: 72, y: 670, size: 11, font});
  return doc.save();
}

async function main() {
  const base = process.argv[2]?.replace(/\/$/, "");
  if (!base || !/^https?:\/\//.test(base)) {
    console.error("Usage: tsx scripts/groom-simulate-app.ts <baseUrl> [--pdf f.pdf] [--record a.json] [--email e] [--pet name] [--owner name]");
    process.exit(1);
  }
  const pet = arg("pet") ?? "Rex";
  const owner = arg("owner") ?? "Test Owner";
  const email = arg("email") ?? "owner@example.com";

  // 1. Groomer profile + services + first open slot in the next 14 days.
  const profile = await json<{name: string; acceptsVaccineRecords: boolean}>(await fetch(`${base}/v1/groom/profile`));
  console.log(`Groomer: ${profile.name} (accepts vaccine records: ${profile.acceptsVaccineRecords})`);
  const services = await json<{id: string; name: string; durationMinutes: number}[]>(await fetch(`${base}/v1/booking/services`));
  if (services.length === 0) throw new Error("This groomer has no bookable services yet.");
  const service = services[0]!;
  const from = new Date();
  const to = new Date(from.getTime() + 14 * 86_400_000);
  const {slots} = await json<{slots: {startAt: string}[]}>(
    await fetch(`${base}/v1/booking/availability?serviceId=${encodeURIComponent(service.id)}&from=${from.toISOString()}&to=${to.toISOString()}`),
  );
  if (slots.length === 0) throw new Error("No open slots in the next 14 days.");
  console.log(`Booking "${service.name}" at ${slots[0]!.startAt}`);

  // 2. Book.
  const booked = await json<{appointmentId: string; token: string}>(
    await fetch(`${base}/v1/booking/book`, {
      method: "POST",
      headers: {"content-type": "application/json"},
      body: JSON.stringify({serviceId: service.id, startAt: slots[0]!.startAt, client: {name: owner, email}, petName: pet}),
    }),
  );
  console.log(`Booked appointment ${booked.appointmentId}`);
  if (!profile.acceptsVaccineRecords) {
    console.log("The groomer has no records key yet, so no vaccination records were sent.");
    return;
  }

  // 3. Seal records + PDFs to the groomer's key.
  const key = await json<{alg: string; keyId: string; publicKey: string}>(await fetch(`${base}/v1/booking/vaccines/key`));
  const pdfPaths = args("pdf");
  const pdfs = pdfPaths.length
    ? pdfPaths.map((p) => ({name: basename(p), bytes: new Uint8Array(readFileSync(p))}))
    : [{name: `${pet}-sample-certificate.pdf`, bytes: await samplePdf(pet)}];
  const records = args("record").map((p) => JSON.parse(readFileSync(p, "utf8")) as unknown);

  const {envelope, contentKey} = createEnvelope(fromBase64(key.publicKey));
  const manifest = {
    v: 1,
    pet: {name: pet},
    owner: {name: owner, email},
    records,
    files: await Promise.all(pdfs.map(async (p) => ({name: p.name, mimeType: "application/pdf", byteLength: p.bytes.length, sha256: await sha256Hex(p.bytes)}))),
    sentAt: new Date().toISOString(),
  };
  const sealedFiles = pdfs.map((p) => sealPayload(p.bytes, contentKey));
  const tokenQs = `token=${encodeURIComponent(booked.token)}`;
  const created = await json<{packetId: string; uploads: {index: number; path: string}[]}>(
    await fetch(`${base}/v1/booking/appointments/${booked.appointmentId}/vaccines?${tokenQs}`, {
      method: "POST",
      headers: {"content-type": "application/json"},
      body: JSON.stringify({
        envelope,
        manifest: toBase64(sealPayload(new TextEncoder().encode(JSON.stringify(manifest)), contentKey)),
        files: sealedFiles.map((f) => ({byteLength: f.length})),
      }),
    }),
  );
  for (const upload of created.uploads) {
    const res = await json<{state: string}>(
      await fetch(`${base}${upload.path}?${tokenQs}`, {method: "PUT", headers: {"content-type": "application/octet-stream"}, body: sealedFiles[upload.index] as BodyInit}),
    );
    console.log(`Uploaded file ${upload.index + 1}/${created.uploads.length} - packet ${res.state}`);
  }
  const status = await json<{state: string}>(await fetch(`${base}/v1/booking/appointments/${booked.appointmentId}/vaccines?${tokenQs}`));
  console.log(`Sent ${records.length} record(s) and ${pdfs.length} PDF(s). Packet ${created.packetId} is ${status.state}.`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});

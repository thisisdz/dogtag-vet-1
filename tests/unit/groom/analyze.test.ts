import {describe, expect, it} from "vitest";
import {PDFDocument} from "pdf-lib";
import {recordTypeKey} from "@dogtag/standard";
import {buildVaccinationRecord} from "@/lib/records/build";
import type {RecordChainDeps} from "@/lib/records/verifier";
import {analyzePacket, parseRecordRootKeyword} from "@/lib/groom/analyze";
import {packetManifestSchema} from "@/lib/groom/manifest";
import {sha256Hex} from "@/lib/groom/packetCrypto";
import {buildSummaryPdf, readPdfKeywords} from "@/lib/groom/summaryPdf";
import {generateCertificatePdf} from "@/lib/records/certificatePdf";

const CHAIN_ID = 1337;
const CLONE = "0x0000000000000000000000000000000000c10be5";
const OPERATOR = "0x0000000000000000000000000000000000000ff1";

function artifact(validUntil = "2099-01-01") {
  const {leaves, root} = buildVaccinationRecord(
    {
      targetDisease: "rabies",
      vaccineProductName: "Rabvac 3",
      vaccineManufacturer: "Boehringer Ingelheim",
      batchLotNumber: "LOT-998",
      vaccinationDate: "2026-09-01",
      validFrom: "2026-09-01",
      validUntil,
    },
    {dogTagIdField: "424242", issuer: {chainId: CHAIN_ID, contract: CLONE, operator: OPERATOR}},
  );
  return {protocolVersion: "dogtag-v2/1", artifactType: "record" as const, root, disclosed: leaves, obfuscatedLeafHashes: [], reservedLeafHashes: []};
}

const chain: RecordChainDeps = {
  readRootIssuer: async () => CLONE,
  readRecordTypeOf: async () => recordTypeKey("VACCINATION"),
  readIsValidRoot: async () => true,
  readIssuedBy: async () => OPERATOR,
};

async function pdfWithKeywords(keywords?: string): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  doc.addPage();
  if (keywords) doc.setKeywords([keywords]);
  return doc.save();
}

const deps = (overrides: Partial<RecordChainDeps> = {}) => ({
  chain: {...chain, ...overrides},
  chainId: CHAIN_ID,
  sha256Hex,
  readPdfRecordRoot: async (bytes: Uint8Array) => parseRecordRootKeyword(await readPdfKeywords(bytes)),
});

describe("analyzePacket", () => {
  it("verifies records on chain and matches the vet's certificate PDF to its record", async () => {
    const record = artifact();
    const certificate = await pdfWithKeywords(`dogtag-record-root:${record.root}`);
    const ownPhoto = await pdfWithKeywords();
    const manifest = packetManifestSchema.parse({
      v: 1,
      pet: {name: "Rex"},
      records: [record],
      files: [
        {name: "rabies.pdf", mimeType: "application/pdf", byteLength: certificate.length, sha256: await sha256Hex(certificate)},
        {name: "old-vet.pdf", mimeType: "application/pdf", byteLength: ownPhoto.length, sha256: await sha256Hex(ownPhoto)},
      ],
    });

    const result = await analyzePacket(manifest, [certificate, ownPhoto], deps());
    expect(result.vaccines).toHaveLength(1);
    expect(result.vaccines[0]).toMatchObject({name: "rabies", result: "valid", validUntil: "2099-01-01", product: "Rabvac 3"});
    expect(result.files.map((f) => f.check)).toEqual(["matches_verified_record", "owner_uploaded"]);
    expect(result.summary).toEqual({
      petName: "Rex",
      files: [
        {name: "rabies.pdf", byteLength: certificate.length, sha256: await sha256Hex(certificate), check: "matches_verified_record"},
        {name: "old-vet.pdf", byteLength: ownPhoto.length, sha256: await sha256Hex(ownPhoto), check: "owner_uploaded"},
      ],
      vaccines: [{name: "rabies", validUntil: "2099-01-01", result: "valid"}],
    });
  });

  it("an unanchored record is not verified, and its PDF does not count as matched", async () => {
    const record = artifact();
    const certificate = await pdfWithKeywords(`dogtag-record-root:${record.root}`);
    const manifest = packetManifestSchema.parse({
      v: 1,
      pet: {name: "Rex"},
      records: [record],
      files: [{name: "rabies.pdf", mimeType: "application/pdf", byteLength: certificate.length, sha256: await sha256Hex(certificate)}],
    });
    const result = await analyzePacket(manifest, [certificate], deps({readRootIssuer: async () => "0x0000000000000000000000000000000000000000"}));
    expect(result.vaccines[0]).toMatchObject({result: "not_verified"});
    expect(result.vaccines[0]!.reason).toMatch(/never issued/);
    expect(result.files[0]!.check).toBe("owner_uploaded");
  });

  it("reports expired and revoked records as such", async () => {
    const manifest = packetManifestSchema.parse({v: 1, pet: {name: "Rex"}, records: [artifact("2020-01-01")], files: []});
    expect((await analyzePacket(manifest, [], deps())).vaccines[0]!.result).toBe("expired");
    const fresh = packetManifestSchema.parse({v: 1, pet: {name: "Rex"}, records: [artifact()], files: []});
    expect((await analyzePacket(fresh, [], deps({readIsValidRoot: async () => false}))).vaccines[0]!.result).toBe("revoked");
  });

  it("a tampered record or a swapped PDF is caught", async () => {
    const record = {...artifact(), root: `0x${"a".repeat(64)}`};
    const pdf = await pdfWithKeywords();
    const manifest = packetManifestSchema.parse({
      v: 1,
      pet: {name: "Rex"},
      records: [record, {not: "an artifact"}],
      files: [{name: "x.pdf", mimeType: "application/pdf", byteLength: pdf.length, sha256: "0".repeat(64)}],
    });
    const result = await analyzePacket(manifest, [pdf], deps());
    expect(result.vaccines.map((v) => v.result)).toEqual(["not_verified", "not_verified"]);
    expect(result.files[0]!.check).toBe("hash_mismatch");
    const missing = await analyzePacket(manifest, [null], deps());
    expect(missing.files[0]!.check).toBe("hash_mismatch");
  });
});

describe("certificate PDFs carry their record root", () => {
  it("generateCertificatePdf writes dogtag-record-root into Keywords, and the groom reader finds it", async () => {
    const root = `0x${"ab".repeat(32)}`;
    const pdf = await generateCertificatePdf({
      clinic: {name: "Acme Vet", addressLines: []},
      pet: {name: "Rex"},
      vaccine: {
        targetDisease: "rabies",
        productName: "Rabvac 3",
        manufacturer: "BI",
        lotNumber: "L1",
        vaccinationDate: "2026-09-01",
        validFrom: "2026-09-01",
        validUntil: "2027-09-01",
      },
      dogTagId: "1",
      recordId: "r1",
      chain: {},
      recordRoot: root,
      checkUrl: "https://vet.example.com/c/ABC",
      validity: "valid",
    });
    expect(parseRecordRootKeyword(await readPdfKeywords(new Uint8Array(pdf)))).toBe(root);
  });
});

describe("buildSummaryPdf", () => {
  it("produces a loadable PDF even with non-Latin names", async () => {
    const bytes = await buildSummaryPdf({
      groomerName: "Happy Paws",
      petName: "Rex 🐶",
      ownerName: "Zoë Ng",
      receivedAt: "today",
      checkedAt: "today",
      vaccines: [{name: "rabies", result: "valid", validUntil: "2027-09-01"}, {name: "dhpp", result: "not_verified", reason: "Never issued."}],
      files: [{name: "rabies.pdf", check: "matches_verified_record", sha256: "0".repeat(64)}],
    });
    const doc = await PDFDocument.load(bytes);
    expect(doc.getPageCount()).toBe(1);
    expect(doc.getTitle()).toContain("Rex");
  });
});

import {describe, expect, it} from "vitest";
import {PDFParse} from "pdf-parse";
import {generateCertificatePdf, type CertificatePdfInput} from "@/lib/records/certificatePdf";

/** The vaccination certificate (Phase 3): every field the plan lists is printed, identifiers in
 * full, and a reprint of a revoked/expired record carries a banner that says so. */

function fixture(overrides: Partial<CertificatePdfInput> = {}): CertificatePdfInput {
  return {
    clinic: {
      name: "Riverside Animal Hospital",
      addressLines: ["12 River Rd", "Springfield, IL 62701"],
      contactEmail: "hello@riverside.example",
      phone: "+1 555 0100",
      domain: "riverside.example",
    },
    vet: "Dr. Jane Doe (IL-VET-12345)",
    pet: {name: "Biscuit", species: "Dog", breed: "Beagle", microchip: "985112345678901"},
    owner: {name: "Sam Owner"},
    vaccine: {
      targetDisease: "Rabies",
      productName: "Imrab 3",
      manufacturer: "Boehringer Ingelheim",
      lotNumber: "LOT-7781A",
      vaccinationDate: "2026-10-01",
      validFrom: "2026-10-01",
      validUntil: "2029-09-30",
      nextDueDate: "2029-09-30",
    },
    dogTagId: "1234567890123456789012345678901234567890",
    recordId: "6f1c2a9e-0b7d-4c55-9a3e-2f1d0c9b8a77",
    chain: {chainId: 135, contract: "0x86d9ac6c094783e6a27d3bdbb6ef868060256c75", txHash: `0x${"ab".repeat(32)}`, blockNumber: 4242},
    checkUrl: "https://vet.example.com/c/AbCdEfGhIjKlMnOpQrStUv",
    validity: "valid",
    ...overrides,
  };
}

async function pdfText(pdf: Buffer): Promise<string> {
  const parser = new PDFParse({data: new Uint8Array(pdf)});
  try {
    // Wrapped identifiers come back split across lines; join so a full value can be matched.
    return (await parser.getText()).text.replace(/\s*\n\s*/g, " ");
  } finally {
    await parser.destroy();
  }
}

describe("generateCertificatePdf", () => {
  it("renders a one-page PDF with every certificate field", async () => {
    const pdf = await generateCertificatePdf(fixture());
    expect(pdf.subarray(0, 5).toString("ascii")).toBe("%PDF-");
    const parser = new PDFParse({data: new Uint8Array(pdf)});
    const info = await parser.getText();
    await parser.destroy();
    expect(info.pages).toHaveLength(1);

    const text = await pdfText(pdf);
    for (const expected of [
      "Riverside Animal Hospital",
      "12 River Rd",
      "Rabies - Biscuit",
      "Dog, Beagle",
      "985112345678901",
      "Sam Owner",
      "Imrab 3",
      "Boehringer Ingelheim",
      "LOT-7781A",
      "Oct 1, 2026 to Sep 30, 2029",
      "Dr. Jane Doe (IL-VET-12345)",
      "6f1c2a9e-0b7d-4c55-9a3e-2f1d0c9b8a77",
      "0x86d9ac6c094783e6a27d3bdbb6ef868060256c75",
      "ROAX (chain 135), block 4242",
      "Scan to check this certificate",
      "https://vet.example.com/c/AbCdEfGhIjKlMnOpQrStUv",
    ]) {
      expect(text).toContain(expected);
    }
    // The letter-spaced heading extracts with gaps between letters.
    expect(text.replace(/ /g, "")).toContain("VACCINATIONCERTIFICATE");
    // Identifiers are printed whole (they may wrap), never middle-truncated.
    expect(text.replace(/ /g, "")).toContain("1234567890123456789012345678901234567890");
    expect(text.replace(/ /g, "")).toContain(`0x${"ab".repeat(32)}`);
    expect(text).not.toContain("REVOKED");
  });

  it("stamps a revoked record so a reprint can't pass for a valid one", async () => {
    const text = await pdfText(await generateCertificatePdf(fixture({validity: "revoked"})));
    expect(text).toContain("REVOKED - this record is no longer valid");
  });

  it("stamps an expired record", async () => {
    const text = await pdfText(await generateCertificatePdf(fixture({validity: "expired"})));
    expect(text).toContain("EXPIRED");
  });

  it("still renders when optional details are missing", async () => {
    const pdf = await generateCertificatePdf(
      fixture({vet: undefined, owner: undefined, pet: {name: "Rex"}, clinic: {name: "Solo Vet", addressLines: []}, chain: {}}),
    );
    const text = await pdfText(pdf);
    expect(text).toContain("Solo Vet");
    expect(text).toContain("Not recorded");
    expect(text).not.toContain("Owner");
  });
});

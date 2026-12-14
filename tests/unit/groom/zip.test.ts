import {describe, expect, it} from "vitest";
import {buildZip, crc32} from "@/lib/groom/zip";

/** Minimal reader for the stored entries buildZip writes, via the central directory. */
function readZip(bytes: Uint8Array): {name: string; data: Uint8Array}[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const eocd = bytes.length - 22;
  expect(view.getUint32(eocd, true)).toBe(0x06054b50);
  const count = view.getUint16(eocd + 10, true);
  let p = view.getUint32(eocd + 16, true);
  const out = [];
  for (let i = 0; i < count; i++) {
    expect(view.getUint32(p, true)).toBe(0x02014b50);
    const size = view.getUint32(p + 20, true);
    const nameLen = view.getUint16(p + 28, true);
    const local = view.getUint32(p + 42, true);
    const name = new TextDecoder().decode(bytes.subarray(p + 46, p + 46 + nameLen));
    const localNameLen = view.getUint16(local + 26, true);
    const data = bytes.subarray(local + 30 + localNameLen, local + 30 + localNameLen + size);
    expect(crc32(data)).toBe(view.getUint32(p + 16, true));
    out.push({name, data});
    p += 46 + nameLen;
  }
  return out;
}

describe("buildZip", () => {
  it("crc32 matches the standard check value", () => {
    expect(crc32(new TextEncoder().encode("123456789"))).toBe(0xcbf43926);
  });

  it("writes stored entries with UTF-8 names that read back byte-for-byte", () => {
    const a = new TextEncoder().encode("%PDF-1.7 a");
    const b = new Uint8Array(70_000).map((_, i) => i % 251);
    const zip = buildZip([
      {path: "Rex_Smith/Rex_2026-12-20_Rabies.pdf", data: a},
      {path: "Zoë_Ng\\summary.pdf", data: b},
    ]);
    const entries = readZip(zip);
    expect(entries.map((e) => e.name)).toEqual(["Rex_Smith/Rex_2026-12-20_Rabies.pdf", "Zoë_Ng/summary.pdf"]);
    expect(Array.from(entries[0]!.data)).toEqual(Array.from(a));
    expect(Buffer.from(entries[1]!.data).equals(Buffer.from(b))).toBe(true);
  });

  it("an empty archive is just the end record", () => {
    expect(buildZip([]).length).toBe(22);
  });
});

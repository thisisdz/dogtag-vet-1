import {describe, expect, it} from "vitest";
import nacl from "tweetnacl";
import {
  createEnvelope,
  fromBase64,
  generateRecipientKeyPair,
  isValidPublicKey,
  keyIdFor,
  openEnvelope,
  openPayload,
  sealPayload,
  sha256Hex,
  toBase64,
} from "@/lib/groom/packetCrypto";

describe("dogtag-groom-v1 packet crypto", () => {
  it("round-trips: only the groomer's secret key recovers the content key and payloads", () => {
    const groomer = generateRecipientKeyPair();
    const {envelope, contentKey} = createEnvelope(groomer.publicKey);
    expect(envelope.alg).toBe("dogtag-groom-v1");
    expect(envelope.recipientKeyId).toBe(groomer.keyId);

    const pdf = new TextEncoder().encode("%PDF-1.7 pretend vaccination certificate");
    const sealed = sealPayload(pdf, contentKey);
    expect(sealed.length).toBe(pdf.length + 40);

    const recovered = openEnvelope(envelope, groomer.secretKey);
    expect(recovered).not.toBeNull();
    expect(Array.from(openPayload(sealed, recovered!)!)).toEqual(Array.from(pdf));
  });

  it("another key cannot open the envelope", () => {
    const groomer = generateRecipientKeyPair();
    const stranger = generateRecipientKeyPair();
    const {envelope} = createEnvelope(groomer.publicKey);
    expect(openEnvelope(envelope, stranger.secretKey)).toBeNull();
  });

  it("a tampered payload or envelope fails closed", () => {
    const groomer = generateRecipientKeyPair();
    const {envelope, contentKey} = createEnvelope(groomer.publicKey);
    const sealed = sealPayload(new Uint8Array([1, 2, 3, 4]), contentKey);
    sealed[sealed.length - 1]! ^= 1;
    expect(openPayload(sealed, contentKey)).toBeNull();
    expect(openPayload(new Uint8Array(10), contentKey)).toBeNull();

    const wrapped = fromBase64(envelope.wrappedKey);
    wrapped[30]! ^= 1;
    expect(openEnvelope({...envelope, wrappedKey: toBase64(wrapped)}, groomer.secretKey)).toBeNull();
    expect(openEnvelope({...envelope, alg: "other" as never}, groomer.secretKey)).toBeNull();
  });

  it("each seal uses a fresh nonce", () => {
    const key = nacl.randomBytes(32);
    const a = sealPayload(new Uint8Array([7]), key);
    const b = sealPayload(new Uint8Array([7]), key);
    expect(toBase64(a)).not.toBe(toBase64(b));
  });

  it("keyIdFor is the first 16 bytes of SHA-512, hex", () => {
    const pk = new Uint8Array(32).fill(1);
    const expected = Array.from(nacl.hash(pk).subarray(0, 16), (b) => b.toString(16).padStart(2, "0")).join("");
    expect(keyIdFor(pk)).toBe(expected);
    expect(keyIdFor(pk)).toMatch(/^[0-9a-f]{32}$/);
  });

  it("validates public keys and hashes like the manifest expects", async () => {
    expect(isValidPublicKey(toBase64(new Uint8Array(32)))).toBe(true);
    expect(isValidPublicKey(toBase64(new Uint8Array(31)))).toBe(false);
    expect(await sha256Hex(new TextEncoder().encode("abc"))).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  });
});

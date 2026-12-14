import nacl from "tweetnacl";

/**
 * The end-to-end encrypted vaccination packet (docs/GROOM-PORTAL.md, docs/GROOM-APP-API.md).
 *
 * The DogTag app seals a pet's vaccination records and PDFs to the groomer's public key. The
 * groomer's browser generates that key pair and keeps the secret key, so the server only ever
 * relays bytes it cannot read. This module is isomorphic (browser + Node) and has no server
 * imports: the portal's inbox opens packets with it, and the tests and the simulator script seal
 * them with it, exactly as the app must.
 *
 * Format `dogtag-groom-v1` (only tweetnacl primitives, so React Native can use the same library):
 * - A fresh random 32-byte content key `K` per packet.
 * - `wrappedKey` = `keyNonce(24) || nacl.box(K, keyNonce, groomerPublicKey, ephemeralSecretKey)`,
 *   with a fresh ephemeral X25519 key pair whose public half travels as `ephemeralPublicKey`.
 * - Every payload (the JSON manifest and each PDF) = `nonce(24) || nacl.secretbox(bytes, nonce, K)`,
 *   each with its own random nonce.
 * - `recipientKeyId` = first 16 bytes of SHA-512(groomerPublicKey), hex - lets the portal tell which
 *   of its keys a packet was sealed to.
 */
export const PACKET_ALG = "dogtag-groom-v1" as const;
const NONCE_BYTES = nacl.box.nonceLength; // 24

export interface SealedEnvelope {
  alg: typeof PACKET_ALG;
  recipientKeyId: string;
  /** base64 */
  ephemeralPublicKey: string;
  /** base64 of keyNonce || box */
  wrappedKey: string;
}

export function toBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== "undefined") return Buffer.from(bytes).toString("base64");
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

export function fromBase64(value: string): Uint8Array {
  if (typeof Buffer !== "undefined") return new Uint8Array(Buffer.from(value, "base64"));
  const binary = atob(value);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

export function keyIdFor(publicKey: Uint8Array): string {
  return toHex(nacl.hash(publicKey).subarray(0, 16));
}

export function generateRecipientKeyPair(): {publicKey: Uint8Array; secretKey: Uint8Array; keyId: string} {
  const pair = nacl.box.keyPair();
  return {publicKey: pair.publicKey, secretKey: pair.secretKey, keyId: keyIdFor(pair.publicKey)};
}

export function isValidPublicKey(base64: string): boolean {
  try {
    return fromBase64(base64).length === nacl.box.publicKeyLength;
  } catch {
    return false;
  }
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

/** nonce || secretbox(bytes) under the packet's content key. */
export function sealPayload(bytes: Uint8Array, contentKey: Uint8Array): Uint8Array {
  const nonce = nacl.randomBytes(NONCE_BYTES);
  return concat(nonce, nacl.secretbox(bytes, nonce, contentKey));
}

export function openPayload(sealed: Uint8Array, contentKey: Uint8Array): Uint8Array | null {
  if (sealed.length < NONCE_BYTES + nacl.secretbox.overheadLength) return null;
  return nacl.secretbox.open(sealed.subarray(NONCE_BYTES), sealed.subarray(0, NONCE_BYTES), contentKey);
}

/** Starts a packet for `recipientPublicKey`: returns the envelope to upload and the content key to
 * seal the manifest and files with. */
export function createEnvelope(recipientPublicKey: Uint8Array): {envelope: SealedEnvelope; contentKey: Uint8Array} {
  const contentKey = nacl.randomBytes(nacl.secretbox.keyLength);
  const ephemeral = nacl.box.keyPair();
  const keyNonce = nacl.randomBytes(NONCE_BYTES);
  const boxed = nacl.box(contentKey, keyNonce, recipientPublicKey, ephemeral.secretKey);
  return {
    contentKey,
    envelope: {
      alg: PACKET_ALG,
      recipientKeyId: keyIdFor(recipientPublicKey),
      ephemeralPublicKey: toBase64(ephemeral.publicKey),
      wrappedKey: toBase64(concat(keyNonce, boxed)),
    },
  };
}

/** Recovers the content key with the groomer's secret key; null when this key cannot open it. */
export function openEnvelope(envelope: SealedEnvelope, recipientSecretKey: Uint8Array): Uint8Array | null {
  if (envelope.alg !== PACKET_ALG) return null;
  try {
    const wrapped = fromBase64(envelope.wrappedKey);
    const ephemeralPublicKey = fromBase64(envelope.ephemeralPublicKey);
    if (ephemeralPublicKey.length !== nacl.box.publicKeyLength || wrapped.length <= NONCE_BYTES) return null;
    return nacl.box.open(wrapped.subarray(NONCE_BYTES), wrapped.subarray(0, NONCE_BYTES), ephemeralPublicKey, recipientSecretKey);
  } catch {
    return null;
  }
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes as BufferSource);
  return toHex(new Uint8Array(digest));
}

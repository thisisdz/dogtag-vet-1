"use client";

/**
 * The groomer's browser-side storage (IndexedDB database `dogtag-groom`). This is the only place
 * the records SECRET keys and the decrypted vaccination files ever live:
 * - `keys`: every records key pair this browser holds (the keyring), by keyId.
 * - `records`: one entry per picked-up packet - the decrypted PDFs, check results and summary.
 * - `prefs`: the chosen save folder (a File System Access directory handle, where supported).
 */

const DB_NAME = "dogtag-groom";
const DB_VERSION = 1;

export interface StoredKey {
  keyId: string;
  /** base64 */
  publicKey: string;
  /** base64 */
  secretKey: string;
  createdAt: string;
}

export type FileCheck = "matches_verified_record" | "owner_uploaded" | "hash_mismatch";
export type VaccineResult = "valid" | "expired" | "revoked" | "not_yet_valid" | "hidden" | "pending" | "not_verified";

export interface StoredRecordFile {
  name: string;
  /** The name it was saved under in the chosen folder / Downloads. */
  savedAs: string;
  byteLength: number;
  sha256: string;
  check: FileCheck;
  data: Blob;
}

export interface StoredVaccine {
  name: string;
  product?: string;
  vaccinationDate?: string;
  validFrom?: string;
  validUntil?: string;
  issuer?: string;
  root?: string;
  result: VaccineResult;
  /** Why it is `not_verified`, in plain words. */
  reason?: string;
}

export interface StoredRecord {
  packetId: string;
  appointmentId: string;
  appointmentStartAt?: number;
  serviceName?: string;
  clientName?: string;
  petName: string;
  breed?: string;
  ownerName?: string;
  ownerEmail?: string;
  ownerPhone?: string;
  receivedAt: string;
  files: StoredRecordFile[];
  vaccines: StoredVaccine[];
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains("keys")) db.createObjectStore("keys", {keyPath: "keyId"});
      if (!db.objectStoreNames.contains("records")) db.createObjectStore("records", {keyPath: "packetId"});
      if (!db.objectStoreNames.contains("prefs")) db.createObjectStore("prefs");
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function tx<T>(store: string, mode: IDBTransactionMode, run: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await openDb();
  try {
    return await new Promise<T>((resolve, reject) => {
      const t = db.transaction(store, mode);
      const req = run(t.objectStore(store));
      t.oncomplete = () => resolve(req.result);
      t.onerror = () => reject(t.error);
      t.onabort = () => reject(t.error);
    });
  } finally {
    db.close();
  }
}

export const listKeys = () => tx<StoredKey[]>("keys", "readonly", (s) => s.getAll() as IDBRequest<StoredKey[]>);
export const getKey = (keyId: string) => tx<StoredKey | undefined>("keys", "readonly", (s) => s.get(keyId) as IDBRequest<StoredKey | undefined>);
export const putKey = (key: StoredKey) => tx("keys", "readwrite", (s) => s.put(key));

export const listRecords = () => tx<StoredRecord[]>("records", "readonly", (s) => s.getAll() as IDBRequest<StoredRecord[]>);
export const getRecord = (packetId: string) => tx<StoredRecord | undefined>("records", "readonly", (s) => s.get(packetId) as IDBRequest<StoredRecord | undefined>);
export const putRecord = (record: StoredRecord) => tx("records", "readwrite", (s) => s.put(record));
export const deleteRecord = (packetId: string) => tx("records", "readwrite", (s) => s.delete(packetId));

export const getPref = <T,>(name: string) => tx<T | undefined>("prefs", "readonly", (s) => s.get(name) as IDBRequest<T | undefined>);
export const setPref = (name: string, value: unknown) => tx("prefs", "readwrite", (s) => s.put(value, name));
export const deletePref = (name: string) => tx("prefs", "readwrite", (s) => s.delete(name));

/** Asks the browser not to evict this site's storage under pressure (best effort). */
export async function requestPersistentStorage(): Promise<boolean> {
  try {
    return (await navigator.storage?.persist?.()) ?? false;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------------------------
// Recovery file: the whole keyring, encrypted with a passphrase the groomer chooses.
// PBKDF2-SHA256 (600k iterations) -> AES-256-GCM, all WebCrypto.

const RECOVERY_KIND = "dogtag-groom-recovery";
const PBKDF2_ITERATIONS = 600_000;

interface RecoveryFile {
  kind: typeof RECOVERY_KIND;
  v: 1;
  createdAt: string;
  keyIds: string[];
  kdf: {name: "PBKDF2-SHA256"; iterations: number; salt: string};
  cipher: {name: "AES-256-GCM"; iv: string; data: string};
}

function b64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

function unb64(value: string): Uint8Array {
  const s = atob(value);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

async function deriveKey(passphrase: string, salt: Uint8Array, iterations: number): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey("raw", new TextEncoder().encode(passphrase), "PBKDF2", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    {name: "PBKDF2", hash: "SHA-256", salt: salt as BufferSource, iterations},
    base,
    {name: "AES-GCM", length: 256},
    false,
    ["encrypt", "decrypt"],
  );
}

export async function buildRecoveryFile(keys: StoredKey[], passphrase: string): Promise<Blob> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const aes = await deriveKey(passphrase, salt, PBKDF2_ITERATIONS);
  const plaintext = new TextEncoder().encode(JSON.stringify(keys));
  const data = new Uint8Array(await crypto.subtle.encrypt({name: "AES-GCM", iv: iv as BufferSource}, aes, plaintext as BufferSource));
  const file: RecoveryFile = {
    kind: RECOVERY_KIND,
    v: 1,
    createdAt: new Date().toISOString(),
    keyIds: keys.map((k) => k.keyId),
    kdf: {name: "PBKDF2-SHA256", iterations: PBKDF2_ITERATIONS, salt: b64(salt)},
    cipher: {name: "AES-256-GCM", iv: b64(iv), data: b64(data)},
  };
  return new Blob([JSON.stringify(file, null, 2)], {type: "application/json"});
}

/** Decrypts a recovery file; throws "wrong_passphrase" or "not_a_recovery_file". */
export async function readRecoveryFile(text: string, passphrase: string): Promise<StoredKey[]> {
  let file: RecoveryFile;
  try {
    file = JSON.parse(text) as RecoveryFile;
  } catch {
    throw new Error("not_a_recovery_file");
  }
  if (file?.kind !== RECOVERY_KIND || file.v !== 1) throw new Error("not_a_recovery_file");
  const aes = await deriveKey(passphrase, unb64(file.kdf.salt), file.kdf.iterations);
  let plaintext: ArrayBuffer;
  try {
    plaintext = await crypto.subtle.decrypt({name: "AES-GCM", iv: unb64(file.cipher.iv) as BufferSource}, aes, unb64(file.cipher.data) as BufferSource);
  } catch {
    throw new Error("wrong_passphrase");
  }
  const keys = JSON.parse(new TextDecoder().decode(plaintext)) as StoredKey[];
  if (!Array.isArray(keys) || keys.some((k) => typeof k.keyId !== "string" || typeof k.secretKey !== "string")) {
    throw new Error("not_a_recovery_file");
  }
  return keys;
}

export function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

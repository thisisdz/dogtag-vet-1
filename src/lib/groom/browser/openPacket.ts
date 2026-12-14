"use client";

import {createPublicClient, http, type Address, type Hex} from "viem";
import {vetIssuerAbi, vetIssuerFactoryAbi} from "@/lib/abi";
import {roax} from "@/lib/chains";
import {publicEnv} from "@/lib/env.public";
import {analyzePacket, parseRecordRootKeyword, type AnalyzedFile, type AnalyzedVaccine} from "@/lib/groom/analyze";
import {packetManifestSchema, type PacketManifest, type PickupSummary} from "@/lib/groom/manifest";
import {fromBase64, openEnvelope, openPayload, sha256Hex, type SealedEnvelope} from "@/lib/groom/packetCrypto";
import {readPdfKeywords} from "@/lib/groom/summaryPdf";
import type {RecordChainDeps} from "@/lib/records/verifier";
import {getKey} from "@/lib/groom/browser/store";

/** Chain reads from the groomer's own browser, straight to the ROAX RPC (nothing decrypted is
 * ever sent to the portal server to be checked). */
function browserChainDeps(): RecordChainDeps {
  const client = createPublicClient({chain: roax, transport: http(publicEnv.roaxRpcUrl)});
  const factory = publicEnv.vetIssuerFactoryAddress as Address;
  return {
    readRootIssuer: async (root) =>
      (await client.readContract({address: factory, abi: vetIssuerFactoryAbi, functionName: "rootIssuer", args: [root as Hex]})) as string,
    readRecordTypeOf: async (clone, root) =>
      (await client.readContract({address: clone as Address, abi: vetIssuerAbi, functionName: "recordTypeOf", args: [root as Hex]})) as string,
    readIsValidRoot: async (clone, root) =>
      (await client.readContract({address: clone as Address, abi: vetIssuerAbi, functionName: "isValid", args: [root as Hex]})) as boolean,
    readIssuedBy: async (clone, root) =>
      (await client.readContract({address: clone as Address, abi: vetIssuerAbi, functionName: "issuedBy", args: [root as Hex]})) as string,
  };
}

export type OpenFailure =
  | {code: "no_key"; keyId: string}
  | {code: "cannot_open"}
  | {code: "bad_manifest"}
  | {code: "server"; message: string};

export interface OpenedPacket {
  packetId: string;
  manifest: PacketManifest;
  files: {meta: AnalyzedFile; bytes: Uint8Array | null}[];
  vaccines: AnalyzedVaccine[];
  summary: PickupSummary;
}

async function fetchJson<T>(url: string): Promise<T> {
  const res = await fetch(url, {cache: "no-store"});
  const body = await res.json().catch(() => null);
  if (!res.ok) throw new Error(body?.error?.message ?? `Request failed (${res.status}).`);
  return body as T;
}

/** Downloads, decrypts and checks a packet entirely in this browser. Does NOT mark it picked up. */
export async function openPacket(packetId: string): Promise<{ok: true; packet: OpenedPacket} | {ok: false; failure: OpenFailure}> {
  let wire: {envelope: SealedEnvelope; manifest: string; fileCount: number};
  try {
    wire = await fetchJson(`/api/groom/packets/${encodeURIComponent(packetId)}`);
  } catch (error) {
    return {ok: false, failure: {code: "server", message: (error as Error).message}};
  }

  const stored = await getKey(wire.envelope.recipientKeyId);
  if (!stored) return {ok: false, failure: {code: "no_key", keyId: wire.envelope.recipientKeyId}};
  const contentKey = openEnvelope(wire.envelope, fromBase64(stored.secretKey));
  if (!contentKey) return {ok: false, failure: {code: "cannot_open"}};

  const manifestBytes = openPayload(fromBase64(wire.manifest), contentKey);
  if (!manifestBytes) return {ok: false, failure: {code: "cannot_open"}};
  let manifest: PacketManifest;
  try {
    const parsed = packetManifestSchema.safeParse(JSON.parse(new TextDecoder().decode(manifestBytes)));
    if (!parsed.success || parsed.data.files.length !== wire.fileCount) return {ok: false, failure: {code: "bad_manifest"}};
    manifest = parsed.data;
  } catch {
    return {ok: false, failure: {code: "bad_manifest"}};
  }

  const fileBytes: (Uint8Array | null)[] = [];
  for (let i = 0; i < wire.fileCount; i++) {
    const res = await fetch(`/api/groom/packets/${encodeURIComponent(packetId)}/files/${i}`, {cache: "no-store"});
    if (!res.ok) {
      fileBytes.push(null);
      continue;
    }
    fileBytes.push(openPayload(new Uint8Array(await res.arrayBuffer()), contentKey));
  }

  const analyzed = await analyzePacket(manifest, fileBytes, {
    chain: browserChainDeps(),
    chainId: roax.id,
    sha256Hex,
    readPdfRecordRoot: async (bytes) => parseRecordRootKeyword(await readPdfKeywords(bytes)),
  });

  return {
    ok: true,
    packet: {
      packetId,
      manifest,
      files: analyzed.files.map((meta) => ({meta, bytes: fileBytes[meta.index] ?? null})),
      vaccines: analyzed.vaccines,
      summary: analyzed.summary,
    },
  };
}

/** Tells the relay the packet is safely saved: it deletes the ciphertext and keeps the summary. */
export async function confirmPickup(packetId: string, summary: PickupSummary): Promise<void> {
  const res = await fetch(`/api/groom/packets/${encodeURIComponent(packetId)}/pickup`, {
    method: "POST",
    headers: {"Content-Type": "application/json"},
    body: JSON.stringify(summary),
  });
  if (!res.ok) {
    const body = await res.json().catch(() => null);
    throw new Error(body?.error?.message ?? `Pickup failed (${res.status}).`);
  }
}

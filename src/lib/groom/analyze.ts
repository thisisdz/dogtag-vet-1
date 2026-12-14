import type {RecordArtifact as RecordArtifactWire} from "@dogtag/standard";
import {verifyPresentedRecordArtifact, type RecordChainDeps, type RecordVerifyStage} from "@/lib/records/verifier";
import type {PacketManifest, PickupSummary} from "@/lib/groom/manifest";

/**
 * Turns an opened packet (decrypted manifest + PDFs) into what the groomer sees: a result per
 * vaccine record (checked against the ROAX chain) and a check per PDF. Isomorphic and free of I/O
 * apart from the injected chain reads and PDF reader, so it is unit tested in Node and runs
 * unchanged in the groomer's browser.
 */

export type FileCheck = "matches_verified_record" | "owner_uploaded" | "hash_mismatch";
export type VaccineResult = PickupSummary["vaccines"][number]["result"];

export interface AnalyzedVaccine {
  name: string;
  product?: string;
  vaccinationDate?: string;
  validFrom?: string;
  validUntil?: string;
  issuer?: string;
  root?: string;
  result: VaccineResult;
  reason?: string;
}

export interface AnalyzedFile {
  index: number;
  name: string;
  byteLength: number;
  sha256: string;
  check: FileCheck;
}

export interface AnalyzeDeps {
  chain: RecordChainDeps;
  chainId: number;
  sha256Hex(bytes: Uint8Array): Promise<string>;
  /** The record root a DogTag certificate PDF carries in its Keywords, if any. */
  readPdfRecordRoot(bytes: Uint8Array): Promise<string | null>;
}

const PDF_ROOT_PREFIX = "dogtag-record-root:";

/** Pulls `dogtag-record-root:0x...` out of a PDF Keywords string. */
export function parseRecordRootKeyword(keywords: string | undefined | null): string | null {
  if (!keywords) return null;
  const match = keywords.match(/dogtag-record-root:(0x[0-9a-fA-F]{64})/);
  return match ? match[1]!.toLowerCase() : null;
}
export {PDF_ROOT_PREFIX};

function leaf(artifact: unknown, keyPath: string): string | undefined {
  const disclosed = (artifact as {disclosed?: {keyPath?: unknown; value?: unknown}[]})?.disclosed;
  if (!Array.isArray(disclosed)) return undefined;
  const found = disclosed.find((l) => l?.keyPath === keyPath);
  return typeof found?.value === "string" ? found.value : undefined;
}

function reasonFor(stage: Exclude<RecordVerifyStage, {stage: "verified"}>): string {
  switch (stage.stage) {
    case "crypto_failed":
      return "The record's contents don't match its fingerprint - it may have been altered.";
    case "chain_unreadable":
      return "The ROAX chain couldn't be reached. Try again later.";
    case "wrong_chain":
      return "This record was issued on a different chain.";
    case "not_anchored":
      return stage.reason === "root_unset" ? "This record was never issued on the DogTag chain." : "The chain disagrees with who this record says issued it.";
  }
}

export async function analyzePacket(
  manifest: PacketManifest,
  files: (Uint8Array | null)[],
  deps: AnalyzeDeps,
): Promise<{vaccines: AnalyzedVaccine[]; files: AnalyzedFile[]; summary: PickupSummary}> {
  const vaccines: AnalyzedVaccine[] = [];
  const verifiedRoots = new Set<string>();

  for (const artifact of manifest.records) {
    const base = {
      name: leaf(artifact, "targetDisease") ?? leaf(artifact, "recordType") ?? "Vaccination",
      product: leaf(artifact, "vaccineProductName"),
      vaccinationDate: leaf(artifact, "vaccinationDate"),
      validFrom: leaf(artifact, "validFrom"),
      validUntil: leaf(artifact, "validUntil"),
      issuer: leaf(artifact, "issuer.name"),
      root: typeof (artifact as {root?: unknown})?.root === "string" ? ((artifact as {root: string}).root.toLowerCase()) : undefined,
    };
    let stage: RecordVerifyStage;
    try {
      stage = await verifyPresentedRecordArtifact(artifact as RecordArtifactWire, deps.chain, deps.chainId);
    } catch {
      stage = {stage: "crypto_failed"};
    }
    if (stage.stage === "verified") {
      if (base.root) verifiedRoots.add(base.root);
      vaccines.push({...base, result: stage.validity});
    } else {
      vaccines.push({...base, result: "not_verified", reason: reasonFor(stage)});
    }
  }

  const analyzedFiles: AnalyzedFile[] = [];
  for (const [index, meta] of manifest.files.entries()) {
    const bytes = files[index] ?? null;
    if (!bytes) {
      analyzedFiles.push({index, name: meta.name, byteLength: 0, sha256: meta.sha256, check: "hash_mismatch"});
      continue;
    }
    const sha256 = await deps.sha256Hex(bytes);
    let check: FileCheck;
    if (sha256 !== meta.sha256) {
      check = "hash_mismatch";
    } else {
      const root = await deps.readPdfRecordRoot(bytes).catch(() => null);
      check = root && verifiedRoots.has(root) ? "matches_verified_record" : "owner_uploaded";
    }
    analyzedFiles.push({index, name: meta.name, byteLength: bytes.length, sha256, check});
  }

  const summary: PickupSummary = {
    petName: manifest.pet.name,
    files: analyzedFiles.map((f) => ({name: f.name, byteLength: f.byteLength, sha256: f.sha256, check: f.check})),
    vaccines: vaccines.map((v) => ({name: v.name, ...(v.validUntil ? {validUntil: v.validUntil} : {}), result: v.result})),
  };
  return {vaccines, files: analyzedFiles, summary};
}

/** "Valid", "Expired", ... for badges and the summary PDF. */
export const VACCINE_RESULT_LABEL: Record<VaccineResult, string> = {
  valid: "Valid",
  expired: "Expired",
  revoked: "Revoked",
  not_yet_valid: "Not yet valid",
  hidden: "Dates withheld",
  pending: "Not issued",
  not_verified: "Not verified",
};

export const FILE_CHECK_LABEL: Record<FileCheck, string> = {
  matches_verified_record: "Matches verified record",
  owner_uploaded: "Owner-uploaded, not chain-verified",
  hash_mismatch: "Damaged - doesn't match what the owner sent",
};

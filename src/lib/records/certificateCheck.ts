import "server-only";
import {readIsValidRoot} from "@/lib/chainRead";
import {getClinicSettings} from "@/lib/models/ClinicSettings";
import {Pet, type PetDoc} from "@/lib/models/Pet";
import {RecordArtifact, type RecordArtifactDoc} from "@/lib/models/RecordArtifact";
import {CERTIFICATE_CODE, leafValue} from "@/lib/records/certificate";
import {computeRecordValidity, type RecordValidity} from "@/lib/records/validity";

/** What the public check page (`/c/<code>`) may show - deliberately nothing about the owner, the
 * microchip or the DogTag ID: anyone holding the paper can open it. */
export interface CertificateCheck {
  validity: RecordValidity;
  /** False when the live chain read failed and `validity` comes from the last confirmed status. */
  chainChecked: boolean;
  petName: string;
  vaccine: string;
  product?: string;
  validFrom?: string;
  validUntil?: string;
  issuer: string;
  txHash?: string;
  checkedAt: Date;
}

const CHAIN_READ_TIMEOUT_MS = 5000;

export type IsValidRootReader = (contract: string, root: string) => Promise<boolean>;

const liveIsValidRoot: IsValidRootReader = (contract, root) => readIsValidRoot(contract as `0x${string}`, root as `0x${string}`);

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return Promise.race([promise, new Promise<T>((_, reject) => setTimeout(() => reject(new Error("chain read timed out")), ms))]);
}

/**
 * The current status of the record behind a certificate code. An active record is re-checked on
 * chain (`isValid(root)` on the issuing contract) so a revocation shows even before this deployment
 * has synced it; if the chain can't be reached, the last confirmed status is shown and flagged.
 * Null for a malformed or unknown code, or a record that never reached the chain.
 */
export async function checkCertificate(code: string, isValidRoot: IsValidRootReader = liveIsValidRoot, now = new Date()): Promise<CertificateCheck | null> {
  if (!CERTIFICATE_CODE.test(code)) return null;
  const record = await RecordArtifact.findOne({certificateCode: code}).lean<RecordArtifactDoc>();
  if (!record || (record.status !== "active" && record.status !== "revoked")) return null;

  let status = record.status;
  let chainChecked = record.status === "revoked"; // a confirmed revocation needs no re-check
  if (record.status === "active" && record.chain.contract) {
    try {
      const valid = await withTimeout(isValidRoot(record.chain.contract, record.root), CHAIN_READ_TIMEOUT_MS);
      chainChecked = true;
      if (!valid) status = "revoked";
    } catch {
      chainChecked = false;
    }
  }

  const v = (keyPath: string) => leafValue(record, keyPath);
  const [pet, settings] = await Promise.all([Pet.findOne({petId: record.petId}, {name: 1}).lean<Pick<PetDoc, "name">>(), getClinicSettings()]);
  return {
    validity: computeRecordValidity(status, v("validFrom"), v("validUntil"), now),
    chainChecked,
    petName: pet?.name ?? "Unknown pet",
    vaccine: v("targetDisease") ?? "Vaccination",
    product: v("vaccineProductName"),
    validFrom: v("validFrom"),
    validUntil: v("validUntil"),
    issuer: v("issuer.name") ?? settings.businessProfile?.name ?? "Veterinary clinic",
    txHash: record.chain.txHash,
    checkedAt: now,
  };
}

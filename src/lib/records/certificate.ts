import "server-only";
import {randomBytes} from "node:crypto";
import {getServerEnv} from "@/lib/env";
import {formatBusinessAddressLines} from "@/lib/format";
import {Client, type ClientDoc} from "@/lib/models/Client";
import {getClinicSettings} from "@/lib/models/ClinicSettings";
import {Pet, type PetDoc} from "@/lib/models/Pet";
import {RecordArtifact, type RecordArtifactDoc} from "@/lib/models/RecordArtifact";
import {computeRecordValidity} from "@/lib/records/validity";
import {generateCertificatePdf, type CertificatePdfInput} from "@/lib/records/certificatePdf";

/** `/c/<code>` codes: 16 random bytes as base64url (22 characters) - unguessable, URL-safe and
 * short enough for a QR on paper. */
export const CERTIFICATE_CODE = /^[A-Za-z0-9_-]{22}$/;

export function generateCertificateCode(): string {
  return randomBytes(16).toString("base64url");
}

export function certificateCheckUrl(code: string, requestOrigin?: string): string {
  const base = (getServerEnv().PUBLIC_BASE_URL ?? requestOrigin ?? "").replace(/\/$/, "");
  return `${base}/c/${code}`;
}

/** The record's certificate code, assigning one on first use. Concurrent callers converge on
 * whichever code was written first. */
export async function ensureCertificateCode(recordId: string): Promise<string | null> {
  const existing = await RecordArtifact.findOne({recordId}, {certificateCode: 1}).lean<Pick<RecordArtifactDoc, "certificateCode">>();
  if (!existing) return null;
  if (existing.certificateCode) return existing.certificateCode;
  await RecordArtifact.updateOne({recordId, certificateCode: {$exists: false}}, {$set: {certificateCode: generateCertificateCode()}});
  const after = await RecordArtifact.findOne({recordId}, {certificateCode: 1}).lean<Pick<RecordArtifactDoc, "certificateCode">>();
  return after?.certificateCode ?? null;
}

export function leafValue(record: Pick<RecordArtifactDoc, "leaves">, keyPath: string): string | undefined {
  return record.leaves.find((l) => l.keyPath === keyPath)?.value;
}

/** The owner a record is delivered to and named on its certificate: the pet's primary owner when
 * recorded, otherwise its first owner - preferring one with an email address on file. */
export async function findRecordOwner(pet: Pick<PetDoc, "ownerClientIds" | "primaryOwnerClientId">): Promise<Pick<ClientDoc, "clientId" | "name" | "email"> | null> {
  const ids = [...new Set([pet.primaryOwnerClientId, ...pet.ownerClientIds].filter((id): id is string => Boolean(id)))];
  if (ids.length === 0) return null;
  const clients = await Client.find({clientId: {$in: ids}}, {clientId: 1, name: 1, email: 1}).lean<Pick<ClientDoc, "clientId" | "name" | "email">[]>();
  const ordered = ids.map((id) => clients.find((c) => c.clientId === id)).filter((c): c is Pick<ClientDoc, "clientId" | "name" | "email"> => Boolean(c));
  return ordered.find((c) => c.email) ?? ordered[0] ?? null;
}

export interface RecordCertificate {
  pdf: Buffer;
  filename: string;
  code: string;
  checkUrl: string;
}

/** Builds the certificate PDF for a vaccination record from the record's own leaves (what was
 * anchored), the pet and owner, and the clinic profile. Null when the record does not exist. */
export async function buildRecordCertificate(recordId: string, requestOrigin?: string): Promise<RecordCertificate | null> {
  const record = await RecordArtifact.findOne({recordId}).lean<RecordArtifactDoc>();
  if (!record) return null;
  const code = await ensureCertificateCode(recordId);
  if (!code) return null;

  const [pet, settings] = await Promise.all([Pet.findOne({petId: record.petId}).lean<PetDoc>(), getClinicSettings()]);
  const owner = pet ? await findRecordOwner(pet) : null;
  const profile = settings.businessProfile ?? {};
  const v = (keyPath: string) => leafValue(record, keyPath);
  const checkUrl = certificateCheckUrl(code, requestOrigin);
  const petName = pet?.name ?? "Unknown pet";

  const input: CertificatePdfInput = {
    clinic: {
      name: v("issuer.name") ?? profile.name ?? "Veterinary clinic",
      addressLines: formatBusinessAddressLines(profile.address),
      contactEmail: profile.contactEmail,
      phone: profile.phone,
      domain: v("issuer.domain") ?? profile.domain,
      logoUrl: profile.logoUrl,
    },
    vet: v("authorizedVet"),
    pet: {name: petName, species: pet?.species, breed: pet?.breed, microchip: pet?.microchip?.code},
    owner: owner ? {name: owner.name} : undefined,
    vaccine: {
      targetDisease: v("targetDisease") ?? "Vaccination",
      productName: v("vaccineProductName") ?? "-",
      manufacturer: v("vaccineManufacturer") ?? "-",
      lotNumber: v("batchLotNumber") ?? "-",
      vaccinationDate: v("vaccinationDate") ?? "-",
      validFrom: v("validFrom") ?? "-",
      validUntil: v("validUntil") ?? "-",
      nextDueDate: v("nextDueDate"),
    },
    dogTagId: record.dogTagIdField,
    recordId: record.recordId,
    chain: {chainId: record.chain.chainId, contract: record.chain.contract, txHash: record.chain.txHash, blockNumber: record.chain.blockNumber},
    checkUrl,
    recordRoot: record.root,
    validity: computeRecordValidity(record.status, v("validFrom"), v("validUntil")),
  };

  const safeName = petName.replace(/[^A-Za-z0-9]+/g, "-").replace(/^-|-$/g, "").toLowerCase() || "pet";
  const disease = (v("targetDisease") ?? "vaccination").replace(/[^A-Za-z0-9]+/g, "-").replace(/^-|-$/g, "").toLowerCase();
  return {pdf: await generateCertificatePdf(input), filename: `${safeName}-${disease}-certificate.pdf`, code, checkUrl};
}

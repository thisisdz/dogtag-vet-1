import "server-only";
import {getServerEnv} from "@/lib/env";
import {sendMail, type SendMailOutcome} from "@/lib/mailer";
import {getClinicSettings} from "@/lib/models/ClinicSettings";
import {ArtifactExportSession} from "@/lib/models/ArtifactExportSession";
import {generateHexToken} from "@/lib/models/BindToken";
import {ManualVerificationRequest} from "@/lib/models/ManualVerificationRequest";
import {Pet, type PetDoc} from "@/lib/models/Pet";
import {RecordArtifact, type RecordArtifactDoc, type RecordDeliveryState} from "@/lib/models/RecordArtifact";
import {claimUsability, hashClaimToken, issueClaim} from "@/lib/manualVerification/claimToken";
import {claimUrl} from "@/lib/manualVerification/claims";
import {REDEEM_EXPORT_TTL_SECS, type RedeemResult} from "@/lib/manualVerification/redeem";
import {buildRecordCertificate, findRecordOwner, leafValue} from "@/lib/records/certificate";
import {buildRecordDeliveryEmail} from "@/lib/records/deliveryEmail";

/**
 * Remote delivery of a vet-issued vaccination record to its owner (clinic mode): when the record
 * confirms on chain, the owner's email gets a claim link + QR (`/claim/<token>`, redeemed by the
 * DogTag app exactly like a manual verification claim) and the certificate PDF. Reuses the manual
 * verification claim rules (`claimToken.ts`): 32-hex token stored only as SHA-256, 7-day expiry by
 * default, POST-only redeem that mints a fresh 10-minute `/e/` export. Manual verification records
 * never pass through here - their request owns the claim (`lib/manualVerification/claims.ts`).
 *
 * Exactly-once auto email: the record is queued (`delivery.state: "pending"`) when it turns active
 * (`queueRecordDelivery`), and a send first wins a conditional `pending -> sending` update, so the
 * confirm route and the worker sweep racing on the same record email the owner once.
 */

const CLAIM_TOKEN = /^[0-9a-f]{32}$/;
/** Automatic retries for a failed SMTP send before staff have to press "Send again". */
export const MAX_AUTO_ATTEMPTS = 3;
/** A `sending` claim older than this was left by a crashed process and may be retried. */
export const STALE_SENDING_MS = 10 * 60_000;

export function isClinicMode(): boolean {
  return getServerEnv().DOGTAG_APP_MODE === "clinic";
}

/** Marks a just-confirmed record for automatic delivery (clinic mode only; never re-queues a record
 * that already has delivery state). Called where a record turns active (`reconcile.ts`). */
export async function queueRecordDelivery(recordId: string): Promise<void> {
  if (!isClinicMode()) return;
  if (await ManualVerificationRequest.exists({"vaccination.recordId": recordId})) return;
  await RecordArtifact.updateOne({recordId, delivery: {$exists: false}}, {$set: {delivery: {state: "pending", attempts: 0, redeemCount: 0}}});
}

/** Records the automatic sender may (re)try right now. */
function autoClaimableFilter(now: Date) {
  return {
    status: "active",
    $or: [
      {"delivery.state": "pending"},
      {"delivery.state": "failed", "delivery.attempts": {$lt: MAX_AUTO_ATTEMPTS}},
      {"delivery.state": "sending", "delivery.sendingAt": {$lt: new Date(now.getTime() - STALE_SENDING_MS)}},
    ],
  };
}

/** `auto` - the queued send (worker/confirm); `email` - staff "Email to owner" / "Send again";
 * `link` - staff "Get link" (no email, e.g. the owner has no address on file). */
export type DeliveryMode = "auto" | "email" | "link";

export type DeliveryResult =
  | {
      ok: true;
      state: RecordDeliveryState;
      /** The plaintext link - returned once, never stored (staff can copy it). Absent when nothing
       * was issued (an auto send that lost the race, or an owner with no email). */
      url?: string;
      expiresAt?: Date;
      email?: SendMailOutcome;
      sentTo?: string;
    }
  | {ok: false; status: 404 | 409; code: string; message: string};

export async function deliverRecord(recordId: string, mode: DeliveryMode, requestOrigin?: string): Promise<DeliveryResult> {
  const record = await RecordArtifact.findOne({recordId}).lean<RecordArtifactDoc>();
  if (!record) return {ok: false, status: 404, code: "not_found", message: "Record not found."};
  if (record.status !== "active") return {ok: false, status: 409, code: "not_active", message: "Only an active record can be sent to its owner."};
  if (await ManualVerificationRequest.exists({"vaccination.recordId": recordId})) {
    // Dequeue, so the sweep never retries a record whose request owns its delivery.
    if (mode === "auto") await RecordArtifact.updateOne({recordId, "delivery.state": "pending"}, {$unset: {delivery: ""}});
    return {ok: false, status: 409, code: "manual_verification", message: "This record is delivered from its manual verification request."};
  }

  const pet = await Pet.findOne({petId: record.petId}).lean<PetDoc>();
  const owner = pet ? await findRecordOwner(pet) : null;
  const ownerEmail = owner?.email;
  const now = new Date();

  if (!ownerEmail && mode !== "link") {
    if (mode === "auto") {
      await RecordArtifact.updateOne({recordId, ...autoClaimableFilter(now)}, {$set: {"delivery.state": "no_email"}});
      return {ok: true, state: "no_email"};
    }
    return {ok: false, status: 409, code: "no_email", message: "The owner has no email address on file. Add one to the client, or use Get link."};
  }

  const {token, state: claim} = issueClaim(Math.floor(now.getTime() / 1000), getServerEnv().MANUAL_VERIFICATION_CLAIM_TTL_DAYS);
  const claimSet = {
    "delivery.state": mode === "link" ? "link_only" : "sending",
    "delivery.tokenHash": claim.tokenHash,
    "delivery.exp": claim.exp,
    "delivery.issuedAt": now,
    "delivery.sendingAt": now,
    "delivery.redeemCount": 0,
  };
  const won =
    mode === "auto"
      ? await RecordArtifact.updateOne({recordId, ...autoClaimableFilter(now)}, {$set: claimSet, $inc: {"delivery.attempts": 1}})
      : await RecordArtifact.updateOne({recordId}, {$set: claimSet, $unset: {"delivery.firstRedeemedAt": ""}, $inc: {"delivery.attempts": mode === "email" ? 1 : 0}});
  // Another sender already took this record (auto only - staff actions always issue a new link).
  if (won.modifiedCount === 0) return {ok: true, state: record.delivery?.state ?? "pending"};

  const url = claimUrl(token, requestOrigin);
  const expiresAt = new Date(claim.exp * 1000);
  if (mode === "link") return {ok: true, state: "link_only", url, expiresAt};

  let certificate: {filename: string; pdf: Buffer} | undefined;
  try {
    const built = await buildRecordCertificate(recordId, requestOrigin);
    if (built) certificate = {filename: built.filename, pdf: built.pdf};
  } catch (err) {
    // The claim link alone still delivers the record; staff can download the PDF from the panel.
    console.error(`[records] certificate PDF failed for ${recordId}; sending the link without it`, err);
  }

  const settings = await getClinicSettings();
  const clinicName = leafValue(record, "issuer.name") ?? settings.businessProfile?.name ?? "Your veterinary clinic";
  const email = await sendMail(
    await buildRecordDeliveryEmail({
      to: ownerEmail!,
      ownerName: owner!.name,
      petName: pet?.name ?? "Your pet",
      vaccine: leafValue(record, "targetDisease") ?? "vaccination",
      clinicName,
      claimUrl: url,
      expiresAt,
      siteHost: new URL(url).host || "vet.dogtagapp.com",
      certificate,
    }),
  );

  const outcomeState: RecordDeliveryState = email === "sent" ? "sent" : email === "logged" ? "logged" : "failed";
  await RecordArtifact.updateOne(
    {recordId, "delivery.tokenHash": claim.tokenHash},
    {$set: {"delivery.state": outcomeState, "delivery.sentTo": ownerEmail, ...(email !== "failed" ? {"delivery.sentAt": new Date()} : {})}},
  );
  return {ok: true, state: outcomeState, url, expiresAt, email, sentTo: ownerEmail};
}

/** The automatic send right after a record confirms - never throws (the confirm itself already
 * succeeded; the worker sweep retries anything left pending). */
export async function deliverRecordBestEffort(recordId: string, requestOrigin?: string): Promise<void> {
  if (!isClinicMode()) return;
  try {
    await deliverRecord(recordId, "auto", requestOrigin);
  } catch (err) {
    console.error(`[records] delivery after confirm failed for ${recordId}`, err);
  }
}

export interface DeliverySweepResult {
  checked: number;
  sent: number;
  failed: number;
}

/** The worker's delivery pass: sends every queued record (and retries failed or abandoned sends). */
export async function sweepRecordDeliveries(limit = 50): Promise<DeliverySweepResult> {
  const result: DeliverySweepResult = {checked: 0, sent: 0, failed: 0};
  if (!isClinicMode()) return result;
  const due = await RecordArtifact.find(autoClaimableFilter(new Date()), {recordId: 1}).sort({"chain.issuedAt": 1}).limit(limit).lean<Pick<RecordArtifactDoc, "recordId">[]>();
  result.checked = due.length;
  for (const {recordId} of due) {
    try {
      const outcome = await deliverRecord(recordId, "auto");
      if (outcome.ok && (outcome.state === "sent" || outcome.state === "logged")) result.sent++;
      else if (outcome.ok && outcome.state === "failed") result.failed++;
    } catch (err) {
      result.failed++;
      console.error(`[worker] record delivery failed for ${recordId}`, err);
    }
  }
  return result;
}

/** The record a delivery claim token belongs to (by hash), or null for a malformed/unknown token. */
export async function findRecordByClaimToken(token: string): Promise<RecordArtifactDoc | null> {
  if (!CLAIM_TOKEN.test(token)) return null;
  return RecordArtifact.findOne({"delivery.tokenHash": hashClaimToken(token)}).lean<RecordArtifactDoc>();
}

/**
 * The record twin of `redeemClaim` (`lib/manualVerification/redeem.ts`), with the same response
 * shape so the DogTag app handles both identically: a fresh `/e/<token>` record export, repeatable
 * until the claim expires.
 */
export async function redeemRecordClaim(record: RecordArtifactDoc, baseUrl: string, now: number): Promise<RedeemResult> {
  const delivery = record.delivery;
  if (!delivery?.tokenHash || delivery.exp == null) return {ok: false, status: 404, code: "not_found", message: "This link isn't valid."};
  if (claimUsability({tokenHash: delivery.tokenHash, exp: delivery.exp}, now) === "expired") {
    return {ok: false, status: 410, code: "claim_expired", message: "This link has expired. Ask the clinic to send a new one."};
  }
  if (record.status !== "active") {
    return {ok: false, status: 409, code: "not_ready", message: "This record is no longer available."};
  }

  const token = generateHexToken();
  await ArtifactExportSession.create({
    token,
    petId: record.petId,
    artifactType: "record",
    recordId: record.recordId,
    root: record.root,
    exp: now + REDEEM_EXPORT_TTL_SECS,
  });
  await RecordArtifact.updateOne(
    {recordId: record.recordId, "delivery.tokenHash": delivery.tokenHash},
    {$inc: {"delivery.redeemCount": 1}, ...(delivery.redeemCount === 0 ? {$set: {"delivery.firstRedeemedAt": new Date(now * 1000)}} : {})},
  );

  const pet = await Pet.findOne({petId: record.petId}, {name: 1}).lean<Pick<PetDoc, "name">>();
  return {
    ok: true,
    kind: "vaccination",
    petName: pet?.name ?? "",
    exportUrl: `${baseUrl.replace(/\/$/, "")}/e/${token}`,
    ttlSecs: REDEEM_EXPORT_TTL_SECS,
  };
}

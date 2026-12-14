import "server-only";
import {getServerEnv} from "@/lib/env";
import {Appointment, type AppointmentDoc} from "@/lib/models/Appointment";
import {
  GroomRecipientKey,
  VaccinePacket,
  VaccinePacketBlob,
  effectivePacketState,
  type GroomRecipientKeyDoc,
  type VaccinePacketDoc,
} from "@/lib/models/Groom";
import {GROOM_MAX_MANIFEST_BYTES, GROOM_SEAL_OVERHEAD, type CreatePacketRequest, type PickupSummary} from "@/lib/groom/manifest";
import {fromBase64} from "@/lib/groom/packetCrypto";
import {trackGroomEvent} from "@/lib/groom/tracking";

/**
 * The encrypted vaccination relay's server half (docs/GROOM-PORTAL.md). Every function here moves
 * or deletes ciphertext; none can decrypt it. Callers handle auth (appointment token for the app,
 * staff session for the portal).
 */

export type RelayError = {ok: false; status: number; code: string; message: string};
const fail = (status: number, code: string, message: string): RelayError => ({ok: false, status, code, message});

export function isGroomMode(): boolean {
  return getServerEnv().DOGTAG_APP_MODE === "groom";
}

/** The appointment behind an app request, checked against its manage token. */
export async function loadAppointmentForToken(appointmentId: string, token: string | null): Promise<{ok: true; appointment: AppointmentDoc} | RelayError> {
  if (!token) return fail(401, "unauthorized", "token is required.");
  const appointment = await Appointment.findOne({appointmentId}).lean<AppointmentDoc>();
  if (!appointment) return fail(404, "not_found", "Appointment not found.");
  if (!appointment.cancelToken || appointment.cancelToken !== token) return fail(401, "unauthorized", "token does not match this appointment.");
  return {ok: true, appointment};
}

async function relayBytesInUse(): Promise<number> {
  const [row] = await VaccinePacket.aggregate<{total: number}>([
    {$match: {state: {$in: ["uploading", "ready"]}, expiresAt: {$gt: new Date()}}},
    {$group: {_id: null, total: {$sum: "$totalBytes"}}},
  ]);
  return row?.total ?? 0;
}

/** Deletes a packet's ciphertext now (pickup, replacement, expiry). Metadata is kept. */
async function deleteCiphertext(packetId: string): Promise<void> {
  await VaccinePacketBlob.deleteMany({packetId});
}

export interface CreatedPacket {
  packetId: string;
  expiresAt: Date;
  state: "uploading" | "ready";
  uploads: {index: number; byteLength: number}[];
}

/**
 * Starts a packet for an appointment: stores the envelope and sealed manifest, and expects
 * `files.length` sealed PDFs next. A second packet for the same appointment replaces an unopened
 * earlier one (the owner re-sending), whose ciphertext is deleted at once.
 */
export async function createPacket(appointment: AppointmentDoc, input: CreatePacketRequest): Promise<{ok: true; packet: CreatedPacket} | RelayError> {
  if (appointment.status === "cancelled" || appointment.status === "no_show" || appointment.status === "completed") {
    return fail(409, "appointment_closed", "This appointment is no longer open.");
  }
  const key = await GroomRecipientKey.findOne({keyId: input.envelope.recipientKeyId}).lean<GroomRecipientKeyDoc>();
  if (!key || !key.active) {
    return fail(409, "stale_recipient_key", "The groomer's records key has changed. Fetch the current key and seal again.");
  }

  let manifest: Uint8Array;
  try {
    manifest = fromBase64(input.manifest);
  } catch {
    return fail(400, "invalid_input", "manifest must be base64.");
  }
  if (manifest.length < GROOM_SEAL_OVERHEAD || manifest.length > GROOM_MAX_MANIFEST_BYTES + GROOM_SEAL_OVERHEAD) {
    return fail(400, "invalid_input", "manifest has an invalid size.");
  }

  const fileSizes = input.files.map((f) => f.byteLength);
  const totalBytes = manifest.length + fileSizes.reduce((sum, n) => sum + n, 0);
  const env = getServerEnv();
  if ((await relayBytesInUse()) + totalBytes > env.GROOM_RELAY_QUOTA_MB * 1024 * 1024) {
    return fail(503, "relay_full", "The groomer's inbox is full right now. Please try again later.");
  }

  // Replace any unopened earlier packet for this appointment.
  const earlier = await VaccinePacket.find({appointmentId: appointment.appointmentId, state: {$in: ["uploading", "ready"]}}).lean<VaccinePacketDoc[]>();
  for (const old of earlier) {
    await deleteCiphertext(old.packetId);
    await VaccinePacket.updateOne({packetId: old.packetId}, {$set: {state: "replaced"}});
  }

  // The relay copy lives for the TTL, but never past a day after the appointment itself.
  const ttlEnd = Date.now() + env.GROOM_RELAY_TTL_DAYS * 86_400_000;
  const afterAppointment = (appointment.startAt + 86_400) * 1000;
  const expiresAt = new Date(Math.max(Date.now() + 3_600_000, Math.min(ttlEnd, afterAppointment)));
  const state = fileSizes.length === 0 ? "ready" : "uploading";

  const packet = await VaccinePacket.create({
    appointmentId: appointment.appointmentId,
    recipientKeyId: key.keyId,
    alg: input.envelope.alg,
    ephemeralPublicKey: input.envelope.ephemeralPublicKey,
    wrappedKey: input.envelope.wrappedKey,
    fileSizes,
    filesReceived: [],
    totalBytes,
    state,
    expiresAt,
  });
  await VaccinePacketBlob.create({packetId: packet.packetId, index: 0, data: Buffer.from(manifest), expireAt: expiresAt});
  if (state === "ready") trackGroomEvent({kind: "vaccines_shared", appointmentId: appointment.appointmentId, pdfCount: 0});

  return {
    ok: true,
    packet: {packetId: packet.packetId, expiresAt, state, uploads: fileSizes.map((byteLength, index) => ({index, byteLength}))},
  };
}

/** Stores one sealed PDF. The packet becomes `ready` once every declared file has arrived. */
export async function uploadPacketFile(
  appointmentId: string,
  packetId: string,
  index: number,
  data: Uint8Array,
): Promise<{ok: true; state: "uploading" | "ready"} | RelayError> {
  const packet = await VaccinePacket.findOne({packetId, appointmentId}).lean<VaccinePacketDoc>();
  if (!packet) return fail(404, "not_found", "Packet not found.");
  if (effectivePacketState(packet) !== "uploading") return fail(409, "not_uploading", "This packet is not accepting uploads.");
  const expected = packet.fileSizes[index];
  if (expected === undefined) return fail(400, "invalid_input", "No file is expected at this index.");
  if (data.length !== expected) return fail(400, "invalid_input", `Expected ${expected} bytes, received ${data.length}.`);

  await VaccinePacketBlob.updateOne(
    {packetId, index: index + 1},
    {$set: {data: Buffer.from(data), expireAt: packet.expiresAt}},
    {upsert: true},
  );
  const updated = await VaccinePacket.findOneAndUpdate({packetId}, {$addToSet: {filesReceived: index}}, {new: true}).lean<VaccinePacketDoc>();
  if (updated && updated.filesReceived.length === updated.fileSizes.length && updated.state === "uploading") {
    const flipped = await VaccinePacket.updateOne({packetId, state: "uploading"}, {$set: {state: "ready"}});
    if (flipped.modifiedCount === 1) trackGroomEvent({kind: "vaccines_shared", appointmentId, pdfCount: updated.fileSizes.length});
    return {ok: true, state: "ready"};
  }
  return {ok: true, state: "uploading"};
}

/** Marks overdue packets expired and drops any ciphertext the TTL monitor has not reached yet. */
export async function sweepExpiredPackets(now = new Date()): Promise<number> {
  const overdue = await VaccinePacket.find({state: {$in: ["uploading", "ready"]}, expiresAt: {$lte: now}}, {packetId: 1}).lean<{packetId: string}[]>();
  for (const {packetId} of overdue) {
    await deleteCiphertext(packetId);
    await VaccinePacket.updateOne({packetId}, {$set: {state: "expired"}});
  }
  return overdue.length;
}

/** The ciphertext the groomer's browser downloads: index 0 is the manifest, 1..n the PDFs. */
export async function readPacketBlob(packetId: string, index: number): Promise<Buffer | null> {
  const blob = await VaccinePacketBlob.findOne({packetId, index}).lean<{data: Buffer | {buffer: ArrayBuffer}}>();
  if (!blob) return null;
  const data = blob.data as unknown;
  if (Buffer.isBuffer(data)) return data;
  // A lean() read returns a BSON Binary.
  const binary = data as {buffer?: Uint8Array};
  return binary.buffer ? Buffer.from(binary.buffer) : null;
}

/** Pickup: the browser has decrypted and saved everything - delete the ciphertext, keep its summary. */
export async function completePickup(packetId: string, staffId: string, summary: PickupSummary): Promise<{ok: true} | RelayError> {
  const packet = await VaccinePacket.findOne({packetId}).lean<VaccinePacketDoc>();
  if (!packet) return fail(404, "not_found", "Packet not found.");
  const state = effectivePacketState(packet);
  if (state !== "ready") return fail(409, "not_ready", `This packet is ${state.replace("_", " ")}.`);
  await deleteCiphertext(packetId);
  await VaccinePacket.updateOne(
    {packetId, state: "ready"},
    {$set: {state: "picked_up", pickedUpAt: new Date(), pickedUpByStaffId: staffId, summary}},
  );
  return {ok: true};
}

/** What the app may know about its own packet: the state only. */
export async function latestPacketForAppointment(appointmentId: string): Promise<VaccinePacketDoc | null> {
  return VaccinePacket.findOne({appointmentId, state: {$ne: "replaced"}}).sort({createdAt: -1}).lean<VaccinePacketDoc>();
}

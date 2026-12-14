import {Schema} from "mongoose";
import {randomUUID} from "node:crypto";
import {getOrCreateModel} from "@/lib/models/registerModel";

/**
 * Groom mode (DOGTAG_APP_MODE=groom, docs/GROOM-PORTAL.md): the encrypted vaccination relay.
 *
 * Nothing here can be read by the server. `GroomRecipientKey` holds only PUBLIC keys (the secret
 * keys live in the groomer's browser). `VaccinePacketBlob` holds ciphertext, removed by a MongoDB
 * TTL index at `expireAt` and deleted outright on pickup. `VaccinePacket` is the metadata that
 * remains: which appointment, sizes, state, and - after pickup - the browser's summary of file
 * names and check outcomes.
 */

export interface GroomRecipientKeyDoc {
  keyId: string;
  /** base64 X25519 public key */
  publicKey: string;
  active: boolean;
  createdByStaffId?: string;
  retiredAt?: Date;
  createdAt: Date;
}

const groomRecipientKeySchema = new Schema<GroomRecipientKeyDoc>(
  {
    keyId: {type: String, required: true, unique: true},
    publicKey: {type: String, required: true},
    active: {type: Boolean, required: true, default: true, index: true},
    createdByStaffId: String,
    retiredAt: Date,
  },
  {timestamps: {createdAt: true, updatedAt: false}},
);

export const GroomRecipientKey = getOrCreateModel<GroomRecipientKeyDoc>("GroomRecipientKey", groomRecipientKeySchema);

export type VaccinePacketState = "uploading" | "ready" | "picked_up" | "expired" | "replaced";

export interface VaccinePacketFileSummary {
  name: string;
  byteLength: number;
  sha256: string;
  check: "matches_verified_record" | "owner_uploaded" | "hash_mismatch";
}

export interface VaccinePacketVaccineSummary {
  name: string;
  validUntil?: string;
  result: "valid" | "expired" | "revoked" | "not_yet_valid" | "hidden" | "pending" | "not_verified";
}

export interface VaccinePacketDoc {
  packetId: string;
  appointmentId: string;
  recipientKeyId: string;
  alg: string;
  ephemeralPublicKey: string;
  wrappedKey: string;
  /** Sealed byte length the app declared for each PDF, in upload order. */
  fileSizes: number[];
  /** Indexes (0-based) of the PDFs already uploaded. */
  filesReceived: number[];
  totalBytes: number;
  state: VaccinePacketState;
  expiresAt: Date;
  pickedUpAt?: Date;
  pickedUpByStaffId?: string;
  summary?: {petName?: string; files: VaccinePacketFileSummary[]; vaccines: VaccinePacketVaccineSummary[]};
  createdAt: Date;
  updatedAt: Date;
}

const vaccinePacketSchema = new Schema<VaccinePacketDoc>(
  {
    packetId: {type: String, required: true, unique: true, default: () => randomUUID()},
    appointmentId: {type: String, required: true, index: true},
    recipientKeyId: {type: String, required: true},
    alg: {type: String, required: true},
    ephemeralPublicKey: {type: String, required: true},
    wrappedKey: {type: String, required: true},
    fileSizes: {type: [Number], default: []},
    filesReceived: {type: [Number], default: []},
    totalBytes: {type: Number, required: true},
    state: {type: String, enum: ["uploading", "ready", "picked_up", "expired", "replaced"], required: true, index: true},
    expiresAt: {type: Date, required: true},
    pickedUpAt: Date,
    pickedUpByStaffId: String,
    summary: {
      type: new Schema(
        {
          petName: String,
          files: [{_id: false, name: String, byteLength: Number, sha256: String, check: String}],
          vaccines: [{_id: false, name: String, validUntil: String, result: String}],
        },
        {_id: false},
      ),
      required: false,
    },
  },
  {timestamps: true},
);

export const VaccinePacket = getOrCreateModel<VaccinePacketDoc>("VaccinePacket", vaccinePacketSchema);

export interface VaccinePacketBlobDoc {
  packetId: string;
  /** 0 = the sealed manifest; 1..n = the sealed PDFs in upload order. */
  index: number;
  data: Buffer;
  expireAt: Date;
}

const vaccinePacketBlobSchema = new Schema<VaccinePacketBlobDoc>({
  packetId: {type: String, required: true},
  index: {type: Number, required: true},
  data: {type: Buffer, required: true},
  // TTL: MongoDB deletes the ciphertext itself once this passes, even if no worker runs.
  expireAt: {type: Date, required: true, expires: 0},
});
vaccinePacketBlobSchema.index({packetId: 1, index: 1}, {unique: true});

export const VaccinePacketBlob = getOrCreateModel<VaccinePacketBlobDoc>("VaccinePacketBlob", vaccinePacketBlobSchema);

export interface GroomSettingsDoc {
  _id: string;
  /** How long the groomer must keep received PDFs; shown on Saved records. */
  retentionYears: number;
}

const groomSettingsSchema = new Schema<GroomSettingsDoc>({
  _id: {type: String, required: true},
  retentionYears: {type: Number, required: true, default: 3, min: 1, max: 25},
});

export const GroomSettings = getOrCreateModel<GroomSettingsDoc>("GroomSettings", groomSettingsSchema);
const GROOM_SETTINGS_ID = "groom";

export async function getGroomSettings(): Promise<GroomSettingsDoc> {
  const existing = await GroomSettings.findById(GROOM_SETTINGS_ID).lean<GroomSettingsDoc>();
  if (existing) return existing;
  return GroomSettings.findOneAndUpdate(
    {_id: GROOM_SETTINGS_ID},
    {$setOnInsert: {retentionYears: 3}},
    {upsert: true, new: true},
  ).lean<GroomSettingsDoc>() as Promise<GroomSettingsDoc>;
}

export async function getActiveRecipientKey(): Promise<GroomRecipientKeyDoc | null> {
  return GroomRecipientKey.findOne({active: true}).sort({createdAt: -1}).lean<GroomRecipientKeyDoc>();
}

/** The packet's state as of now - a `ready`/`uploading` packet past `expiresAt` is `expired` even
 * before the sweep has written that (its ciphertext is already gone via TTL). */
export function effectivePacketState(packet: Pick<VaccinePacketDoc, "state" | "expiresAt">, now = new Date()): VaccinePacketState {
  if ((packet.state === "ready" || packet.state === "uploading") && packet.expiresAt.getTime() <= now.getTime()) return "expired";
  return packet.state;
}

import {z} from "zod";

/** Upload limits for one vaccination packet (docs/GROOM-APP-API.md). */
export const GROOM_MAX_FILES = 5;
export const GROOM_MAX_FILE_BYTES = 10 * 1024 * 1024;
/** Each sealed payload adds a 24-byte nonce and a 16-byte MAC. */
export const GROOM_SEAL_OVERHEAD = 40;
export const GROOM_MAX_MANIFEST_BYTES = 512 * 1024;

/**
 * The decrypted manifest - JSON inside the first sealed payload. Only the groomer's browser ever
 * sees it. `records` are DogTag `RecordArtifact`s exactly as the app holds them (the same JSON a vet
 * claim link delivers); the portal verifies each against the ROAX chain. `files[i]` describes the
 * i-th uploaded PDF; `sha256` is of the plaintext PDF, so a swapped upload is detected.
 */
export const packetManifestSchema = z.object({
  v: z.literal(1),
  pet: z.object({
    name: z.string().trim().min(1).max(100),
    breed: z.string().trim().max(100).optional(),
    dogTagIdDec: z.string().regex(/^\d+$/).max(80).optional(),
  }),
  owner: z.object({name: z.string().trim().max(200).optional(), email: z.string().trim().max(320).optional(), phone: z.string().trim().max(40).optional()}).optional(),
  records: z.array(z.unknown()).max(50).default([]),
  files: z
    .array(
      z.object({
        name: z.string().trim().min(1).max(200),
        mimeType: z.literal("application/pdf"),
        byteLength: z.number().int().positive().max(GROOM_MAX_FILE_BYTES),
        sha256: z.string().regex(/^[0-9a-f]{64}$/),
        /** Optional: the record root this PDF belongs to, when the app knows it. */
        recordRoot: z.string().regex(/^0x[0-9a-fA-F]{64}$/).optional(),
      }),
    )
    .max(GROOM_MAX_FILES)
    .default([]),
  sentAt: z.string().max(40).optional(),
});

export type PacketManifest = z.infer<typeof packetManifestSchema>;

/** The wire body of `POST /v1/booking/appointments/{id}/vaccines`. */
export const createPacketRequestSchema = z.object({
  envelope: z.object({
    alg: z.literal("dogtag-groom-v1"),
    recipientKeyId: z.string().regex(/^[0-9a-f]{32}$/),
    ephemeralPublicKey: z.string().min(40).max(64),
    wrappedKey: z.string().min(40).max(200),
  }),
  /** base64 of nonce || secretbox(manifest JSON) */
  manifest: z.string().min(1).max(Math.ceil((GROOM_MAX_MANIFEST_BYTES + GROOM_SEAL_OVERHEAD) / 3) * 4),
  /** Sealed byte length of each PDF the app will upload next, in order. */
  files: z
    .array(z.object({byteLength: z.number().int().positive().max(GROOM_MAX_FILE_BYTES + GROOM_SEAL_OVERHEAD)}))
    .max(GROOM_MAX_FILES)
    .default([]),
});

export type CreatePacketRequest = z.infer<typeof createPacketRequestSchema>;

/** What the groomer's browser reports back on pickup - the only facts the server keeps once the
 * ciphertext is deleted. No record contents: names, sizes and check outcomes only. */
export const pickupSummarySchema = z.object({
  petName: z.string().trim().max(100).optional(),
  files: z
    .array(
      z.object({
        name: z.string().trim().max(200),
        byteLength: z.number().int().nonnegative(),
        sha256: z.string().regex(/^[0-9a-f]{64}$/),
        check: z.enum(["matches_verified_record", "owner_uploaded", "hash_mismatch"]),
      }),
    )
    .max(GROOM_MAX_FILES),
  vaccines: z
    .array(
      z.object({
        name: z.string().trim().max(120),
        validUntil: z.string().max(40).optional(),
        result: z.enum(["valid", "expired", "revoked", "not_yet_valid", "hidden", "pending", "not_verified"]),
      }),
    )
    .max(50),
});

export type PickupSummary = z.infer<typeof pickupSummarySchema>;

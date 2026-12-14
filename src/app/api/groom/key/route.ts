import {NextResponse} from "next/server";
import {z} from "zod";
import {connectToDatabase} from "@/lib/db";
import {GroomRecipientKey, getActiveRecipientKey, type GroomRecipientKeyDoc} from "@/lib/models/Groom";
import {isGroomMode} from "@/lib/groom/relay";
import {fromBase64, isValidPublicKey, keyIdFor} from "@/lib/groom/packetCrypto";
import {badRequest, requireOwnerSession, requireStaffSession} from "@/lib/staffApi";

const notGroom = () => NextResponse.json({error: {code: "not_found", message: "Groom mode only."}}, {status: 404});

/** `GET /api/groom/key` - the active public records key and every earlier one (key ids only), so
 * the browser can tell whether it holds the matching secret key. */
export async function GET() {
  if (!isGroomMode()) return notGroom();
  const {response} = await requireStaffSession();
  if (response) return response;
  await connectToDatabase();
  const keys = await GroomRecipientKey.find({}).sort({createdAt: -1}).lean<GroomRecipientKeyDoc[]>();
  const active = keys.find((k) => k.active);
  return NextResponse.json({
    active: active ? {keyId: active.keyId, publicKey: active.publicKey, createdAt: active.createdAt} : null,
    history: keys.map((k) => ({keyId: k.keyId, active: k.active, createdAt: k.createdAt, retiredAt: k.retiredAt})),
  });
}

const setKeySchema = z.object({publicKey: z.string().refine(isValidPublicKey, "publicKey must be a base64 32-byte X25519 key.")});

/**
 * `POST /api/groom/key` (owner) - publishes the public half of a key pair the owner's browser just
 * generated. The previous key is retired: the app seals new packets to the new key, and packets
 * already sealed to the old key still open with the old secret key kept in the browser keyring.
 */
export async function POST(request: Request) {
  if (!isGroomMode()) return notGroom();
  const {staff, response} = await requireOwnerSession();
  if (response) return response;
  const parsed = setKeySchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return badRequest("Invalid public key.", parsed.error.flatten());

  const keyId = keyIdFor(fromBase64(parsed.data.publicKey));
  await connectToDatabase();
  const current = await getActiveRecipientKey();
  if (current?.keyId === keyId) return NextResponse.json({keyId});
  await GroomRecipientKey.updateMany({active: true}, {$set: {active: false, retiredAt: new Date()}});
  await GroomRecipientKey.updateOne(
    {keyId},
    {$set: {publicKey: parsed.data.publicKey, active: true, createdByStaffId: staff.staffId}, $unset: {retiredAt: ""}},
    {upsert: true},
  );
  return NextResponse.json({keyId}, {status: 201});
}

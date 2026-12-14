import {NextResponse} from "next/server";
import {connectToDatabase} from "@/lib/db";
import {pickupSummarySchema} from "@/lib/groom/manifest";
import {completePickup, isGroomMode} from "@/lib/groom/relay";
import {badRequest, requireStaffSession} from "@/lib/staffApi";

/**
 * `POST /api/groom/packets/{id}/pickup` - the browser has decrypted, checked and saved the packet.
 * The relay deletes the ciphertext now and keeps only this summary (file names, sizes, hashes and
 * check outcomes; vaccine names, expiry dates and results).
 */
export async function POST(request: Request, {params}: {params: Promise<{id: string}>}) {
  if (!isGroomMode()) return NextResponse.json({error: {code: "not_found", message: "Groom mode only."}}, {status: 404});
  const {session, response} = await requireStaffSession();
  if (response) return response;
  const parsed = pickupSummarySchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return badRequest("Invalid pickup summary.", parsed.error.flatten());
  const {id} = await params;
  await connectToDatabase();
  const result = await completePickup(id, session.user.staffId ?? "unknown", parsed.data);
  if (!result.ok) return NextResponse.json({error: {code: result.code, message: result.message}}, {status: result.status});
  return NextResponse.json({ok: true});
}

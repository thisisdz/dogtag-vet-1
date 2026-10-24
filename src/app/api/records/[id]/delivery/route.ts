import {NextResponse} from "next/server";
import {z} from "zod";
import {connectToDatabase} from "@/lib/db";
import {deliverRecord, isClinicMode} from "@/lib/records/delivery";
import {badRequest, requireStaffSession} from "@/lib/staffApi";

const bodySchema = z.object({mode: z.enum(["email", "link"])});

/**
 * `POST /api/records/:id/delivery` - the record panel's "Email to owner" / "Send again"
 * (`{mode: "email"}`) and "Get link" (`{mode: "link"}`, no email). Either way a NEW claim link is
 * issued and the previous one stops working; the plaintext link is returned once so staff can copy
 * it - it is never stored. Clinic mode only (manual verification records deliver from their
 * request).
 *
 * 200 `{state, url, expiresAt, email?, sentTo?}`; 409 `not_active` / `no_email` / `manual_verification`.
 */
export async function POST(request: Request, {params}: {params: Promise<{id: string}>}) {
  const {response} = await requireStaffSession();
  if (response) return response;
  if (!isClinicMode()) return badRequest("Owner delivery is only available on a clinic deployment.");

  const parsed = bodySchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return badRequest("Malformed delivery request.", parsed.error.flatten());

  const {id: recordId} = await params;
  await connectToDatabase();
  const result = await deliverRecord(recordId, parsed.data.mode, new URL(request.url).origin);
  if (!result.ok) return NextResponse.json({error: {code: result.code, message: result.message}}, {status: result.status});
  return NextResponse.json({state: result.state, url: result.url, expiresAt: result.expiresAt, email: result.email, sentTo: result.sentTo});
}

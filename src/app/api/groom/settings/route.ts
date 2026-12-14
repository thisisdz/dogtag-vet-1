import {NextResponse} from "next/server";
import {z} from "zod";
import {connectToDatabase} from "@/lib/db";
import {GroomSettings, getGroomSettings} from "@/lib/models/Groom";
import {isGroomMode} from "@/lib/groom/relay";
import {badRequest, requireOwnerSession, requireStaffSession} from "@/lib/staffApi";

const notGroom = () => NextResponse.json({error: {code: "not_found", message: "Groom mode only."}}, {status: 404});

export async function GET() {
  if (!isGroomMode()) return notGroom();
  const {response} = await requireStaffSession();
  if (response) return response;
  await connectToDatabase();
  const settings = await getGroomSettings();
  return NextResponse.json({retentionYears: settings.retentionYears});
}

const schema = z.object({retentionYears: z.number().int().min(1).max(25)});

/** `PUT /api/groom/settings` (owner) - how many years received vaccination PDFs must be kept. */
export async function PUT(request: Request) {
  if (!isGroomMode()) return notGroom();
  const {response} = await requireOwnerSession();
  if (response) return response;
  const parsed = schema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return badRequest("retentionYears must be a whole number from 1 to 25.");
  await connectToDatabase();
  await getGroomSettings();
  await GroomSettings.updateOne({_id: "groom"}, {$set: {retentionYears: parsed.data.retentionYears}});
  return NextResponse.json({retentionYears: parsed.data.retentionYears});
}

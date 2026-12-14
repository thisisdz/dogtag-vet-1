import {NextResponse} from "next/server";
import {connectToDatabase} from "@/lib/db";
import {isGroomMode, readPacketBlob} from "@/lib/groom/relay";
import {requireStaffSession} from "@/lib/staffApi";

/** `GET /api/groom/packets/{id}/files/{index}` - one sealed PDF (0-based), as raw ciphertext. */
export async function GET(_request: Request, {params}: {params: Promise<{id: string; index: string}>}) {
  if (!isGroomMode()) return NextResponse.json({error: {code: "not_found", message: "Groom mode only."}}, {status: 404});
  const {response} = await requireStaffSession();
  if (response) return response;
  const {id, index} = await params;
  const i = Number(index);
  if (!Number.isInteger(i) || i < 0) return NextResponse.json({error: {code: "invalid_input", message: "Bad index."}}, {status: 400});
  await connectToDatabase();
  const blob = await readPacketBlob(id, i + 1);
  if (!blob) return NextResponse.json({error: {code: "gone", message: "This file is no longer on the relay."}}, {status: 410});
  return new NextResponse(new Uint8Array(blob), {headers: {"Content-Type": "application/octet-stream", "Cache-Control": "no-store"}});
}

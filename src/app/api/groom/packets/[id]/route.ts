import {NextResponse} from "next/server";
import {connectToDatabase} from "@/lib/db";
import {VaccinePacket, effectivePacketState, type VaccinePacketDoc} from "@/lib/models/Groom";
import {isGroomMode, readPacketBlob} from "@/lib/groom/relay";
import {requireStaffSession} from "@/lib/staffApi";

/** `GET /api/groom/packets/{id}` - the envelope and sealed manifest for the browser to open. */
export async function GET(_request: Request, {params}: {params: Promise<{id: string}>}) {
  if (!isGroomMode()) return NextResponse.json({error: {code: "not_found", message: "Groom mode only."}}, {status: 404});
  const {response} = await requireStaffSession();
  if (response) return response;
  const {id} = await params;
  await connectToDatabase();
  const packet = await VaccinePacket.findOne({packetId: id}).lean<VaccinePacketDoc>();
  if (!packet) return NextResponse.json({error: {code: "not_found", message: "Packet not found."}}, {status: 404});
  const state = effectivePacketState(packet);
  if (state !== "ready") {
    return NextResponse.json({error: {code: "not_ready", message: `This packet is ${state.replace("_", " ")}.`}}, {status: 409});
  }
  const manifest = await readPacketBlob(id, 0);
  if (!manifest) return NextResponse.json({error: {code: "gone", message: "This packet's contents are no longer on the relay."}}, {status: 410});
  return NextResponse.json(
    {
      packetId: packet.packetId,
      appointmentId: packet.appointmentId,
      envelope: {
        alg: packet.alg,
        recipientKeyId: packet.recipientKeyId,
        ephemeralPublicKey: packet.ephemeralPublicKey,
        wrappedKey: packet.wrappedKey,
      },
      manifest: manifest.toString("base64"),
      fileCount: packet.fileSizes.length,
    },
    {headers: {"Cache-Control": "no-store"}},
  );
}

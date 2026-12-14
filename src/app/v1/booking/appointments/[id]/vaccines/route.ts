import {connectToDatabase} from "@/lib/db";
import {createPacketRequestSchema, GROOM_MAX_MANIFEST_BYTES} from "@/lib/groom/manifest";
import {createPacket, isGroomMode, latestPacketForAppointment, loadAppointmentForToken} from "@/lib/groom/relay";
import {effectivePacketState} from "@/lib/models/Groom";
import {enforceRateLimit, errorBody, jsonWithHeaders, readJsonBody} from "@/lib/publicApi";

/**
 * `POST /v1/booking/appointments/{id}/vaccines?token=` (groom mode, docs/GROOM-APP-API.md) - the
 * app starts an encrypted vaccination packet for a booking it just made: the sealed envelope and
 * manifest now, then each sealed PDF with `PUT .../vaccines/{packetId}/files/{index}`. Sending
 * again replaces an unopened earlier packet.
 *
 * `GET` returns the packet's state only (`uploading`, `ready`, `picked_up`, `expired`), so the app
 * can show "Sent" / "Received by the groomer".
 */
export async function POST(request: Request, {params}: {params: Promise<{id: string}>}) {
  const rateLimit = enforceRateLimit(request, "groom-packet-create", 10, 60_000);
  if (rateLimit.limited) return rateLimit.response;
  if (!isGroomMode()) return jsonWithHeaders(errorBody("not_found", "Not available on this deployment."), {status: 404, headers: rateLimit.headers});

  const {id} = await params;
  const token = new URL(request.url).searchParams.get("token");
  const body = await readJsonBody(request, "groom-packet-create", GROOM_MAX_MANIFEST_BYTES * 2);
  if (!body.ok) {
    return jsonWithHeaders(errorBody("invalid_input", body.tooLarge ? "Request body is too large." : "Malformed request."), {status: 400, headers: rateLimit.headers});
  }
  const parsed = createPacketRequestSchema.safeParse(body.body);
  if (!parsed.success) {
    return jsonWithHeaders(errorBody("invalid_input", "Malformed vaccination packet.", parsed.error.flatten()), {status: 400, headers: rateLimit.headers});
  }

  await connectToDatabase();
  const loaded = await loadAppointmentForToken(id, token);
  if (!loaded.ok) return jsonWithHeaders(errorBody(loaded.code, loaded.message), {status: loaded.status, headers: rateLimit.headers});

  const created = await createPacket(loaded.appointment, parsed.data);
  if (!created.ok) return jsonWithHeaders(errorBody(created.code, created.message), {status: created.status, headers: rateLimit.headers});

  const {packet} = created;
  return jsonWithHeaders(
    {
      packetId: packet.packetId,
      state: packet.state,
      expiresAt: packet.expiresAt.toISOString(),
      uploads: packet.uploads.map((u) => ({
        index: u.index,
        byteLength: u.byteLength,
        path: `/v1/booking/appointments/${encodeURIComponent(id)}/vaccines/${packet.packetId}/files/${u.index}`,
      })),
    },
    {status: 201, headers: rateLimit.headers},
  );
}

export async function GET(request: Request, {params}: {params: Promise<{id: string}>}) {
  const rateLimit = enforceRateLimit(request, "groom-packet-status", 30, 60_000);
  if (rateLimit.limited) return rateLimit.response;
  if (!isGroomMode()) return jsonWithHeaders(errorBody("not_found", "Not available on this deployment."), {status: 404, headers: rateLimit.headers});

  const {id} = await params;
  await connectToDatabase();
  const loaded = await loadAppointmentForToken(id, new URL(request.url).searchParams.get("token"));
  if (!loaded.ok) return jsonWithHeaders(errorBody(loaded.code, loaded.message), {status: loaded.status, headers: rateLimit.headers});

  const packet = await latestPacketForAppointment(id);
  if (!packet) return jsonWithHeaders(errorBody("not_found", "No vaccination records have been sent for this booking."), {status: 404, headers: rateLimit.headers});
  return jsonWithHeaders(
    {
      packetId: packet.packetId,
      state: effectivePacketState(packet),
      expiresAt: packet.expiresAt.toISOString(),
      ...(packet.pickedUpAt ? {pickedUpAt: packet.pickedUpAt.toISOString()} : {}),
    },
    {headers: rateLimit.headers},
  );
}

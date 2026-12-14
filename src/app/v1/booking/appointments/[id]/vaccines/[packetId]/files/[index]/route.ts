import {connectToDatabase} from "@/lib/db";
import {GROOM_MAX_FILE_BYTES, GROOM_SEAL_OVERHEAD} from "@/lib/groom/manifest";
import {isGroomMode, loadAppointmentForToken, uploadPacketFile} from "@/lib/groom/relay";
import {enforceRateLimit, errorBody, jsonWithHeaders} from "@/lib/publicApi";

const MAX_BYTES = GROOM_MAX_FILE_BYTES + GROOM_SEAL_OVERHEAD;

/** Reads a raw body with a hard cap, so an oversized upload is refused before it is buffered. */
async function readCapped(request: Request): Promise<Uint8Array | "too_large"> {
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (declared > MAX_BYTES) return "too_large";
  if (!request.body) return new Uint8Array(await request.arrayBuffer());
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const {done, value} = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_BYTES) {
      await reader.cancel().catch(() => undefined);
      return "too_large";
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/**
 * `PUT /v1/booking/appointments/{id}/vaccines/{packetId}/files/{index}?token=` (groom mode) - one
 * sealed PDF (`nonce || secretbox`), as `application/octet-stream`. The server checks only its size.
 */
export async function PUT(request: Request, {params}: {params: Promise<{id: string; packetId: string; index: string}>}) {
  const rateLimit = enforceRateLimit(request, "groom-packet-file", 30, 60_000);
  if (rateLimit.limited) return rateLimit.response;
  if (!isGroomMode()) return jsonWithHeaders(errorBody("not_found", "Not available on this deployment."), {status: 404, headers: rateLimit.headers});

  const {id, packetId, index: indexParam} = await params;
  const index = Number(indexParam);
  if (!Number.isInteger(index) || index < 0) {
    return jsonWithHeaders(errorBody("invalid_input", "index must be a non-negative integer."), {status: 400, headers: rateLimit.headers});
  }

  await connectToDatabase();
  const loaded = await loadAppointmentForToken(id, new URL(request.url).searchParams.get("token"));
  if (!loaded.ok) return jsonWithHeaders(errorBody(loaded.code, loaded.message), {status: loaded.status, headers: rateLimit.headers});

  const body = await readCapped(request);
  if (body === "too_large") {
    return jsonWithHeaders(errorBody("too_large", "This file is larger than the 10 MB limit."), {status: 413, headers: rateLimit.headers});
  }

  const result = await uploadPacketFile(id, packetId, index, body);
  if (!result.ok) return jsonWithHeaders(errorBody(result.code, result.message), {status: result.status, headers: rateLimit.headers});
  return jsonWithHeaders({packetId, index, state: result.state}, {headers: rateLimit.headers});
}

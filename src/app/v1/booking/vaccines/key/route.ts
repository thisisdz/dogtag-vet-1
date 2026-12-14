import {connectToDatabase} from "@/lib/db";
import {getActiveRecipientKey} from "@/lib/models/Groom";
import {isGroomMode} from "@/lib/groom/relay";
import {GROOM_MAX_FILE_BYTES, GROOM_MAX_FILES} from "@/lib/groom/manifest";
import {PACKET_ALG} from "@/lib/groom/packetCrypto";
import {enforceRateLimit, errorBody, jsonWithHeaders} from "@/lib/publicApi";

/**
 * `GET /v1/booking/vaccines/key` (groom mode, docs/GROOM-APP-API.md) - the groomer's current
 * public records key. The app seals vaccination records and PDFs to it before uploading, so only
 * the groomer's browser can open them. 404 `not_configured` until the groomer has created a key.
 */
export async function GET(request: Request) {
  const rateLimit = enforceRateLimit(request, "groom-key", 60, 60_000);
  if (rateLimit.limited) return rateLimit.response;
  if (!isGroomMode()) return jsonWithHeaders(errorBody("not_found", "Not available on this deployment."), {status: 404, headers: rateLimit.headers});

  await connectToDatabase();
  const key = await getActiveRecipientKey();
  if (!key) {
    return jsonWithHeaders(errorBody("not_configured", "This groomer has not set up a records key yet."), {status: 404, headers: rateLimit.headers});
  }
  return jsonWithHeaders(
    {alg: PACKET_ALG, keyId: key.keyId, publicKey: key.publicKey, limits: {maxFiles: GROOM_MAX_FILES, maxFileBytes: GROOM_MAX_FILE_BYTES}},
    {headers: rateLimit.headers},
  );
}

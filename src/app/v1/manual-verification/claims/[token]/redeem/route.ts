import {connectToDatabase} from "@/lib/db";
import {getServerEnv} from "@/lib/env";
import {enforceRateLimit, errorBody, jsonWithHeaders} from "@/lib/publicApi";
import {findRequestByClaimToken} from "@/lib/manualVerification/claims";
import {redeemClaim} from "@/lib/manualVerification/redeem";
import {findRecordByClaimToken, redeemRecordClaim} from "@/lib/records/delivery";

const ROUTE = "/v1/manual-verification/claims/redeem";

/**
 * `POST /v1/manual-verification/claims/:token/redeem` - the DogTag app exchanges an emailed claim
 * link for a fresh delivery session (docs/MANUAL-VERIFICATION-API.md). POST only: opening the link
 * (GET /claim/:token) never redeems anything.
 *
 * One endpoint for every `/claim/<token>` link: a manual verification request's claim, or - on a
 * clinic deployment - the claim emailed with a vet-issued record (`lib/records/delivery.ts`). Both
 * answer with the same shapes, so the app needs no second code path.
 *
 * 200 `{kind: "vaccination", petName, exportUrl, ttlSecs}` - the app then GETs `exportUrl` with its
 *     existing record-import code (the same `/e/<token>` it scans in clinic).
 * 404 `not_found` (unknown/malformed token), 410 `claim_expired` / `claim_revoked`,
 * 409 `not_ready` / `not_supported`, 429 rate limited.
 */
export async function POST(request: Request, {params}: {params: Promise<{token: string}>}) {
  const limited = enforceRateLimit(request, ROUTE, 20, 60_000);
  if (limited.limited) return limited.response;

  const {token} = await params;
  await connectToDatabase();
  const baseUrl = getServerEnv().PUBLIC_BASE_URL ?? new URL(request.url).origin;
  const now = Math.floor(Date.now() / 1000);

  const found = await findRequestByClaimToken(token);
  const record = found ? null : await findRecordByClaimToken(token);
  if (!found && !record) return jsonWithHeaders(errorBody("not_found", "This link isn't valid."), {status: 404, headers: limited.headers});

  const result = found ? await redeemClaim(found, baseUrl, now) : await redeemRecordClaim(record!, baseUrl, now);
  if (!result.ok) return jsonWithHeaders(errorBody(result.code, result.message), {status: result.status, headers: limited.headers});
  return jsonWithHeaders(
    {kind: result.kind, petName: result.petName, exportUrl: result.exportUrl, ttlSecs: result.ttlSecs},
    {headers: limited.headers},
  );
}

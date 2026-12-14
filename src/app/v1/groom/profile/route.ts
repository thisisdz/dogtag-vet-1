import {connectToDatabase} from "@/lib/db";
import {getServerEnv} from "@/lib/env";
import {formatBusinessAddressLines} from "@/lib/format";
import {getBookingSettings} from "@/lib/models/Availability";
import {getClinicSettings} from "@/lib/models/ClinicSettings";
import {getActiveRecipientKey} from "@/lib/models/Groom";
import {isGroomMode} from "@/lib/groom/relay";
import {enforceRateLimit, errorBody, jsonWithHeaders} from "@/lib/publicApi";

/**
 * `GET /v1/groom/profile` (groom mode, docs/GROOM-APP-API.md) - the groomer's public card for the
 * app's groomer list: name, contact, address, timezone, and whether vaccination records can be
 * sent yet (`acceptsVaccineRecords`). Everything here is already public on the business profile.
 */
export async function GET(request: Request) {
  const rateLimit = enforceRateLimit(request, "groom-profile", 60, 60_000);
  if (rateLimit.limited) return rateLimit.response;
  if (!isGroomMode()) return jsonWithHeaders(errorBody("not_found", "Not available on this deployment."), {status: 404, headers: rateLimit.headers});

  await connectToDatabase();
  const [settings, booking, key] = await Promise.all([getClinicSettings(), getBookingSettings(), getActiveRecipientKey()]);
  const profile = settings.businessProfile ?? {};
  const env = getServerEnv();
  return jsonWithHeaders(
    {
      name: profile.name ?? "Groomer",
      ...(profile.logoUrl ? {logoUrl: profile.logoUrl} : {}),
      ...(profile.phone ? {phone: profile.phone} : {}),
      ...(profile.contactEmail ? {email: profile.contactEmail} : {}),
      addressLines: formatBusinessAddressLines(profile.address),
      ...(profile.coordinates ? {coordinates: profile.coordinates} : {}),
      timezone: booking.timezone,
      ...(env.PUBLIC_BASE_URL ? {baseUrl: env.PUBLIC_BASE_URL} : {}),
      acceptsVaccineRecords: Boolean(key),
    },
    {headers: rateLimit.headers},
  );
}

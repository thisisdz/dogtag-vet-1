import {BrandLockup} from "@/components/brand/BrandLockup";
import {Seal} from "@/components/brand/Seal";
import {QrSurface} from "@/components/ui/QrSurface";
import {connectToDatabase} from "@/lib/db";
import {getServerEnv} from "@/lib/env";
import {Pet, type PetDoc} from "@/lib/models/Pet";
import {claimUsability} from "@/lib/manualVerification/claimToken";
import {claimUrl, findRequestByClaimToken} from "@/lib/manualVerification/claims";
import {findRecordByClaimToken} from "@/lib/records/delivery";
import {leafValue} from "@/lib/records/certificate";

export const metadata = {title: "Add to DogTag"};

/**
 * `/claim/<token>` - the page behind the magic link and QR in a manual-verification email. Public
 * and side-effect free: opening it (or an email scanner fetching it) changes nothing; the DogTag
 * app redeems the claim via `POST /v1/manual-verification/claims/:token/redeem`. On a phone with
 * the app, the universal link opens the app directly; this page is the fallback (open-in-app
 * button, store links) and, on a computer, shows the QR to scan.
 *
 * On a clinic deployment the same page serves the claim emailed with a vet-issued record
 * (`lib/records/delivery.ts`), redeemed through the same endpoint.
 */
export default async function ClaimPage({params}: {params: Promise<{token: string}>}) {
  const {token} = await params;
  await connectToDatabase();
  const request = await findRequestByClaimToken(token);
  const record = request ? null : await findRecordByClaimToken(token);
  const env = getServerEnv();
  const now = Math.floor(Date.now() / 1000);
  // Either claim kind reduces to the same {tokenHash, exp} the usability check reads.
  const claim =
    request?.claim ?? (record?.delivery?.tokenHash && record.delivery.exp != null ? {tokenHash: record.delivery.tokenHash, exp: record.delivery.exp} : undefined);
  const state = !claim ? "invalid" : claimUsability(claim, now);
  const petId = request?.petId ?? record?.petId;
  const pet = petId ? await Pet.findOne({petId}, {name: 1}).lean<Pick<PetDoc, "name">>() : null;
  const petName = pet?.name ?? request?.dogtag?.petName ?? "your pet";
  const what = record
    ? `${petName}'s ${leafValue(record, "targetDisease") ?? "vaccination"} vaccination record`
    : request?.kind === "dogtag"
      ? `${petName}'s DogTag`
      : `${petName}'s verified vaccination record`;

  return (
    <div className="flex min-h-dvh flex-col items-center justify-center gap-6 px-4 py-10">
      <BrandLockup height={28} showProduct={false} />
      <div className="card w-full max-w-md rounded-card px-6 pb-6 pt-8 text-center">
        {state === "usable" ? (
          <>
            <div className="mb-5 flex justify-center">
              <Seal size={112} stamp />
            </div>
            <h1 className="text-page-title text-ink">{what} is ready</h1>
            <p className="mt-2 text-body text-ink-muted">Add it to the DogTag app on your phone.</p>
            <a
              href={`${env.DOGTAG_APP_URL_SCHEME}://claim/${token}`}
              className="glass-action mt-6 inline-flex min-h-12 w-full items-center justify-center rounded-control px-5 py-3 text-emphasized font-semibold"
            >
              Open in the DogTag app
            </a>
            {(env.DOGTAG_APP_STORE_URL || env.DOGTAG_PLAY_STORE_URL) && (
              <p className="mt-4 text-caption text-ink-muted">
                Don&apos;t have the app?{" "}
                {env.DOGTAG_APP_STORE_URL && (
                  <a className="text-link hover:underline" href={env.DOGTAG_APP_STORE_URL}>
                    App Store
                  </a>
                )}
                {env.DOGTAG_APP_STORE_URL && env.DOGTAG_PLAY_STORE_URL && " · "}
                {env.DOGTAG_PLAY_STORE_URL && (
                  <a className="text-link hover:underline" href={env.DOGTAG_PLAY_STORE_URL}>
                    Google Play
                  </a>
                )}
              </p>
            )}
            <div className="mt-6 hidden flex-col items-center gap-2 border-t border-border pt-6 sm:flex">
              <p className="text-body text-ink-muted">On a computer? Scan this with your phone:</p>
              <QrSurface data={claimUrl(token)} size={200} />
            </div>
            {claim && (
              <p className="mt-4 text-caption text-ink-muted">
                This link works until {new Date(claim.exp * 1000).toLocaleDateString("en-US", {dateStyle: "long", timeZone: "UTC"})}.
              </p>
            )}
          </>
        ) : (
          <>
            <h1 className="text-section-title text-ink">
              {state === "expired" ? "This link has expired" : state === "revoked" ? "This link was replaced" : "This link isn't valid"}
            </h1>
            <p className="mt-2 text-body text-ink-muted">
              {state === "revoked"
                ? "A newer link was sent to your email - use that one."
                : record
                  ? "Ask the clinic to send you a new link."
                  : "Reply to DogTag's email and we'll send you a new link."}
            </p>
          </>
        )}
      </div>
    </div>
  );
}

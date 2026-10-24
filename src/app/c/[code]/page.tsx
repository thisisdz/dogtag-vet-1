import {BrandLockup} from "@/components/brand/BrandLockup";
import {StatusBadge} from "@/components/ui/StatusBadge";
import {connectToDatabase} from "@/lib/db";
import {computePublicEnv} from "@/lib/env.public";
import {explorerUrl} from "@/lib/explorer";
import {runtimePublicConfig} from "@/lib/publicConfig.server";
import {recordValidityLabel, recordValidityTone} from "@/lib/recordStatusTone";
import {checkCertificate} from "@/lib/records/certificateCheck";
import {formatIsoCalendarDate, type RecordValidity} from "@/lib/records/validity";

export const metadata = {title: "Certificate check", robots: {index: false, follow: false}};
// Always the live status - never a cached render of yesterday's answer.
export const dynamic = "force-dynamic";

const HEADLINE: Partial<Record<RecordValidity, string>> = {
  valid: "This vaccination is valid",
  expired: "This vaccination has expired",
  revoked: "This record was revoked",
  not_yet_valid: "This vaccination isn't valid yet",
};

/**
 * `/c/<code>` - the public page behind the QR on a vaccination certificate PDF. Shows only whether
 * the record is currently valid and the minimum to match it to the paper (pet, vaccine, dates,
 * issuing clinic) - no owner details. Unknown codes and records that never reached the chain get
 * the same "not found" answer.
 */
export default async function CertificateCheckPage({params}: {params: Promise<{code: string}>}) {
  const {code} = await params;
  await connectToDatabase();
  const check = await checkCertificate(code);
  const txLink = check?.txHash ? explorerUrl("roax", "tx", check.txHash, computePublicEnv(runtimePublicConfig())) : "";

  return (
    <div className="flex min-h-dvh flex-col items-center justify-center gap-6 px-4 py-10">
      <BrandLockup height={28} showProduct={false} />
      <div className="card w-full max-w-md rounded-card px-6 pb-6 pt-8">
        {check ? (
          <>
            <div className="text-center">
              <StatusBadge tone={recordValidityTone[check.validity]} label={recordValidityLabel[check.validity]} />
              <h1 className="mt-3 text-page-title text-ink">{HEADLINE[check.validity] ?? "Vaccination certificate"}</h1>
              <p className="mt-1 text-body text-ink-muted">
                {check.vaccine} · {check.petName}
              </p>
            </div>
            <dl className="mt-6 space-y-3 border-t border-border pt-5">
              {check.product && <Row label="Vaccine">{check.product}</Row>}
              {check.validFrom && check.validUntil && (
                <Row label="Valid">
                  {formatIsoCalendarDate(check.validFrom)} to {formatIsoCalendarDate(check.validUntil)}
                </Row>
              )}
              <Row label="Issued by">{check.issuer}</Row>
              <Row label="Checked">
                {check.checkedAt.toLocaleString("en-US", {dateStyle: "medium", timeStyle: "short", timeZone: "UTC"})} UTC
              </Row>
            </dl>
            {!check.chainChecked && (
              <p className="mt-4 text-caption text-ink-muted">
                The blockchain couldn&apos;t be reached just now, so this shows the last confirmed status. Try again in a minute.
              </p>
            )}
            {txLink && (
              <p className="mt-4 text-caption">
                <a className="text-link hover:underline" href={txLink} target="_blank" rel="noopener noreferrer">
                  View the on-chain record
                </a>
              </p>
            )}
          </>
        ) : (
          <div className="text-center">
            <h1 className="text-section-title text-ink">Certificate not found</h1>
            <p className="mt-2 text-body text-ink-muted">
              This code doesn&apos;t match an issued record. Check that the whole link or QR code was scanned, or ask the clinic that issued it.
            </p>
          </div>
        )}
      </div>
    </div>
  );
}

function Row({label, children}: {label: string; children: React.ReactNode}) {
  return (
    <div className="flex justify-between gap-4">
      <dt className="text-caption font-medium uppercase tracking-wide text-ink-muted">{label}</dt>
      <dd className="text-right text-body text-ink">{children}</dd>
    </div>
  );
}

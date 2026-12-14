import {getServerEnv, isDevLoginEnabled} from "@/lib/env";
import {serverBrand} from "@/lib/brand.server";
import {Button, Input} from "@/components/ui/controls";
import {FormField} from "@/components/ui/FormSection";
import {Banner} from "@/components/ui/Banner";
import {BrandLockup} from "@/components/brand/BrandLockup";
import {signInWithDevLogin, signInWithEmail, signInWithGoogle} from "@/app/sign-in/actions";

export default async function SignInPage({searchParams}: {searchParams: Promise<{error?: string}>}) {
  const {error} = await searchParams;
  const env = getServerEnv();
  const googleEnabled = Boolean(env.AUTH_GOOGLE_ID && env.AUTH_GOOGLE_SECRET);
  const emailEnabled = Boolean(env.EMAIL_SERVER && env.EMAIL_FROM);
  const devLoginEnabled = isDevLoginEnabled();
  const brand = serverBrand();
  const manualVerification = brand.mode === "manual_verification";
  const groom = brand.mode === "groom";
  const emailPlaceholder = manualVerification ? "you@dogtagapp.com" : groom ? "you@yourgroomer.example" : "you@clinic.example";

  return (
    <div className="flex min-h-dvh flex-col items-center justify-center gap-6 px-4">
      <BrandLockup height={36} />
      <div className="card w-full max-w-sm rounded-card p-6">
        <h1 className="mb-1 text-section-title text-ink">{manualVerification || groom ? `Sign in to ${brand.product}` : "Staff sign in"}</h1>
        <p className="mb-6 text-body text-ink-muted">
          {manualVerification ? `Access the ${brand.product} workspace.` : <>Access this {brand.org}&apos;s {brand.product} workspace.</>}
        </p>

        {error === "AccessDenied" && (
          <div className="mb-4">
            <Banner tone="danger" title="This email is not authorized for this deployment">
              Ask an owner to invite this address from Settings, then try again.
            </Banner>
          </div>
        )}

        <div className="space-y-4">
          {googleEnabled && (
            <form action={signInWithGoogle}>
              <Button type="submit" variant="secondary" className="w-full">
                Continue with Google
              </Button>
            </form>
          )}

          {emailEnabled && (
            <form action={signInWithEmail} className="space-y-3">
              <FormField label="Email" htmlFor="email-magic-link" helperText="We'll send you a one-time sign-in link.">
                <Input id="email-magic-link" name="email" type="email" required placeholder={emailPlaceholder} />
              </FormField>
              <Button type="submit" className="w-full">
                Send magic link
              </Button>
            </form>
          )}

          {devLoginEnabled && (
            <div className="space-y-3 border-t border-border pt-4">
              <Banner tone="warn" title="Dev login is enabled">
                DEV_LOGIN=1 is set. Never enable this in a production deployment.
              </Banner>
              <form action={signInWithDevLogin} className="space-y-3">
                <FormField label="Email" htmlFor="email-dev-login">
                  <Input id="email-dev-login" name="email" type="email" required placeholder={emailPlaceholder} />
                </FormField>
                <Button type="submit" variant="secondary" className="w-full">
                  Dev sign in (test only)
                </Button>
              </form>
            </div>
          )}

          {!googleEnabled && !emailEnabled && !devLoginEnabled && (
            <Banner tone="danger" title="No sign-in method is configured">
              Set Google OAuth or SMTP credentials, or DEV_LOGIN=1 for local development. See
              .env.example.
            </Banner>
          )}
        </div>
      </div>
    </div>
  );
}

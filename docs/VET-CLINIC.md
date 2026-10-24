# vet.dogtagapp.com - the authorized-vet clinic portal

One codebase, two deployments: **verify.dogtagapp.com** (`DOGTAG_APP_MODE=manual_verification`,
DogTag itself reviews and signs) and **vet.dogtagapp.com** (`DOGTAG_APP_MODE=clinic`, one pilot
clinic issues its own credentials). A later clinic gets its own deployment from the same code.

```
DogTag app ── POST /v1/booking/book ──▶ appointment on the vet's calendar
vet ── MetaMask: issueRecord on the clinic's clone ──▶ ROAX
record confirms ──▶ email to the owner: claim link + QR + certificate PDF
DogTag app ── POST /v1/manual-verification/claims/<token>/redeem ──▶ /e/<token> import
anyone with the paper ── QR ──▶ /c/<code>  Valid / Revoked / Expired
```

## Delivery to the owner (clinic mode)

- When a vet-issued record turns `active` (`markRecordActive` in `src/lib/records/reconcile.ts`),
  it is queued (`delivery.state: "pending"`). The confirm route sends it straight away; the
  worker's delivery sweep (every `MANUAL_VERIFICATION_SYNC_MS`) sends anything left and retries a
  failed send up to 3 times. A conditional `pending -> sending` update means one email per record.
- The email goes to the pet's primary owner (or first owner) with an email address on file. With
  no address the record is marked `no_email`; staff can add one and press **Email to owner**, or
  use **Get link** and pass the link on themselves.
- Claim links follow the manual verification rules (`src/lib/manualVerification/claimToken.ts`):
  32-hex token stored only as SHA-256, valid `MANUAL_VERIFICATION_CLAIM_TTL_DAYS` (7), and opening
  the link grants nothing - the app redeems it by POST for a fresh 10-minute `/e/` export. **Send
  again** and **Get link** issue a new link; the old one stops working.
- Records issued before this existed are never emailed automatically.
- Manual verification mode never queues or sends; its records deliver from their request.

Record panel (pet → Records → **Owner delivery**): status, recipient, expiry, whether the app has
opened it, **Email to owner / Send again**, **Get link**, **Certificate PDF**. The in-person
**Export to phone** QR is unchanged.

## Certificate PDF

`src/lib/records/certificatePdf.ts` (PDFKit, like the invoice): clinic name, address, contact and
logo; veterinarian and accreditation (the record's `authorizedVet` leaf); pet (name, species,
breed, microchip) and owner; product, manufacturer, lot, date given, valid from/until, next due;
DogTag ID, record ID, issuer contract, transaction and block; a QR to `/c/<code>`. A reprint of a
revoked, expired or not-yet-valid record carries a banner. Staff: `GET /api/records/:id/certificate`.

## Public check page - `/c/<code>`

The code is 16 random bytes (22 base64url characters), assigned the first time a certificate is
rendered, and unrelated to the claim token. The page shows Valid / Revoked / Expired / Not yet
valid, the pet's name, vaccine and product, validity dates and the issuing clinic - never the
owner, the microchip or the DogTag ID. An active record is re-checked on chain (`isValid(root)` on
the issuing contract), so a revocation shows even before the portal syncs it; if the chain can't
be reached the last confirmed status is shown and flagged.

## Ken's app-side list

1. Booking: base URL `https://vet.dogtagapp.com` for the existing booking APIs
   (`docs/mobile-booking.md`).
2. Claim links: handle `https://<host>/claim/<token>` (universal link) and `dogtag://claim/<token>`,
   then `POST https://<host>/v1/manual-verification/claims/<token>/redeem` and import the returned
   `exportUrl` with the existing `/e/` code. **The same handling covers Verify and clinic links** -
   the host differs, the endpoint and response are identical:
   - 200 `{kind: "vaccination", petName, exportUrl, ttlSecs}`
   - 404 `not_found`, 410 `claim_expired`, 409 `not_ready`, 429 rate limited.
3. Optional: "Issued by <clinic>" (the record's `issuer.name` leaf) vs "Verified by DogTag".

## Going live (Dom)

1. Cloudflare: follow "vet.dogtagapp.com" in `deploy/cloudflare/README.md` (secrets, stop the PC
   app and tunnel, deploy with `-c wrangler.vet.jsonc`).
2. Clinic identity, in the DogTag admin portal: register the pilot clinic's entity, deploy its
   clone, whitelist the vet's MetaMask wallet as operator. Until then vet.dogtagapp.com shares
   Verify's clone (the database was copied) and the two are indistinguishable on chain.
3. On vet.dogtagapp.com: `/setup` with the new clone, then Settings - clinic profile (name,
   domain, address, logo), the vet's practitioner details (name, accreditation, wallet), services
   and hours. The readiness check turns green.
4. End to end with Ken: the app books → the appointment appears → the vet issues in MetaMask → the
   email arrives with the link and PDF → the app imports the record → the PDF's QR shows Valid.

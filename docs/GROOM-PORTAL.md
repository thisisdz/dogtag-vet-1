# DogTag Groom - groomer portal

DogTag Groom is the dogtag-vet codebase running with `DOGTAG_APP_MODE=groom`, one Cloudflare Worker and one database per grooming business.
The pilot runs at https://groom.dogtagapp.com.

It does three things:
1. **Availability.** The groomer sets services, weekly hours and blocked dates (menu: Services, Availability). The DogTag app reads open slots from `/v1/booking/availability`.
2. **Bookings from the app.** Owners book through `/v1/booking/book`, the same API the vet portal uses. Bookings land in Calendar and Appointments.
3. **Vaccination records, end to end encrypted.** When an owner books, the app sends the pet's DogTag vaccination records and PDFs, locked so only the groomer's browser can open them. The groomer's browser checks each record against the ROAX chain, saves the PDFs to the groomer's computer, and DogTag deletes its encrypted copy.

App-side contract: docs/GROOM-APP-API.md. Prompt for the app: docs/VIBECODE-PROMPT.md.

## What DogTag holds, and what it never holds

| Data | Where it lives |
| --- | --- |
| Records key (secret half) | Only in the groomer's browser (IndexedDB), and in the passphrase-locked recovery file the groomer downloads |
| Records key (public half) | Database (`groomrecipientkeys`) - not secret |
| Vaccination records and PDFs | Encrypted on the relay (`vaccinepacketblobs`) only until the groomer opens them, at most 7 days and never past the day after the appointment. A MongoDB TTL index deletes them even if nothing else runs. Decrypted copies exist only in the groomer's browser and the folder they save to. |
| After pickup | `vaccinepackets.summary`: file names, sizes, SHA-256 hashes, each file's check result, and each vaccine's name, expiry date and result |
| Appointment, client name, pet name | Database, as for any booking |

The server cannot decrypt anything:
- Packets are sealed with X25519 + XSalsa20-Poly1305 (tweetnacl `box` / `secretbox`) to a key the server never sees.
- Chain checks run from the groomer's browser straight to the ROAX RPC.
- The summary PDF is generated in the browser.

`tests/unit/groom/relay.integration.test.ts` checks that no plaintext reaches the database and that pickup and expiry leave no ciphertext behind.

## What the groomer sees

| Page | What it does |
| --- | --- |
| Dashboard | Today's bookings with a vaccinations column (All valid / Check records / Waiting to open / None sent) and any setup steps left |
| Availability | Weekly hours, blocked dates, booking windows (same editor as Settings › Booking) |
| Vaccine inbox | Packets waiting. **Open and save** downloads, decrypts and checks a packet, saves the PDFs plus a "Vaccination check" summary PDF, then tells DogTag to delete its copy. |
| Saved records | Everything opened on this computer, with retention dates, "Download all (zip)", per-file download and summary PDFs |
| Records key | Create the key (owner only; the recovery file downloads before the key is published), download or import a recovery file, replace the key |

Check results:
- **Vaccines:**
  - Valid / Expired / Revoked / Not yet valid: checked on chain.
  - Not verified: the record isn't on chain, was altered, or the chain couldn't be reached. The reason is shown.
- **PDFs:**
  - "Matches verified record": a DogTag vet certificate whose embedded record root, now written into every certificate PDF's Keywords, belongs to a record in the same packet that verified on chain.
  - "Owner-uploaded, not chain-verified": any other PDF.
  - "Damaged": the PDF doesn't match the hash the app sent.

Saving:
- In Chrome and Edge, the groomer picks a folder once. Files go to `<folder>/<Pet>_<Owner>/<Pet>_<date>_<name>.pdf`.
- Safari and Firefox save to Downloads.

### Retention

The groomer keeps the PDFs, not DogTag.
Saved records shows "Keep until" from a retention setting (default 3 years after the appointment; owner can change it).
**Confirm the real rule for each groomer's location before relying on the default.**
Back up the records folder: "Download all (zip)" makes a full copy.

### Keys and computers

- Each computer that opens records needs the key: import the recovery file there.
- Clearing the browser's site data deletes the key. Packets not yet opened can then only be opened after importing the recovery file.
- If both the key and the recovery file are lost, the owner can re-send from the app (sending again replaces an unopened packet).
- Replace key: new packets use the new key. The new recovery file contains old keys too, so packets sent before the change still open.

## Tracking copy

Every groom deployment emails DogTag a short summary when:
- a booking is made (from the app, the web booking page, or by the groomer),
- a booking is cancelled (by the owner or by the groomer),
- an owner's vaccination share finishes uploading.

Details:
- **Recipient:** `TRACKING_BCC_EMAIL` (set in each groom Worker config, default `dom@dogtagapp.com`; `"off"` disables it).
- **Contents:** groomer, service, dog, date and time with timezone, owner name, email and phone, how it was booked, and the appointment ID.
- **It is a separate email**, not a Bcc on the owner's confirmation, because that confirmation contains the owner's manage link and token.
- **Never included:** the token, vaccination contents, PDFs or keys.
- It runs in the background with one retry. A mail failure never blocks or delays a booking.

The DogTag app needs no tracking code for network bookings.

## Go live: the pilot at groom.dogtagapp.com

You run these steps (I don't touch Cloudflare, DNS or Atlas).
Commands run from `deploy/cloudflare` in PowerShell, with Docker Desktop running.

1. **Database:** in Atlas, create a database user limited to a NEW database `dogtag-groom`. Never point two deployments at one database.
2. **Secrets:**
   ```powershell
   npx.cmd wrangler secret put MONGODB_URI -c wrangler.groom.jsonc
   ```
   ```powershell
   npx.cmd wrangler secret put AUTH_SECRET -c wrangler.groom.jsonc
   ```
   ```powershell
   npx.cmd wrangler secret put EMAIL_SERVER -c wrangler.groom.jsonc
   ```
   Optional Google sign-in: `AUTH_GOOGLE_ID` and `AUTH_GOOGLE_SECRET`. Add `https://groom.dogtagapp.com/api/auth/callback/google` as a redirect URI.
3. **Deploy:**
   ```powershell
   npx.cmd wrangler deploy -c wrangler.groom.jsonc
   ```
   This attaches the custom domain groom.dogtagapp.com. Check it with `curl https://groom.dogtagapp.com/api/healthz`.
4. **Directory:**
   ```powershell
   cd groom-directory; npx.cmd wrangler deploy
   ```
   This serves https://groomers.dogtagapp.com/v1/groomers.
5. **Groomer setup:**
   1. Sign in at groom.dogtagapp.com (the first account becomes Owner).
   2. Invite the groomer as Owner in Settings › People.
   3. They fill in Settings › Business profile (name, phone, address; this is what the app shows).
   4. They add their services and set Availability.
   5. They create the Records key on the computer they'll use, keeping the recovery file safe.
6. **Test before the app update:**
   ```powershell
   pnpm exec tsx scripts/groom-simulate-app.ts https://groom.dogtagapp.com --pet Rex --owner "Test Owner" --email you@dogtagapp.com
   ```
   This books the first open slot and sends a sample PDF. Cancel that booking afterwards.

After any secret change or code deploy, bump `CONFIG_REVISION` in wrangler.groom.jsonc and deploy again: containers only read settings when they start.

## Add another groomer

```powershell
node scripts/new-groomer.mjs happy-paws happy-paws.groom.dogtagapp.com
```

This writes `wrangler.groom-happy-paws.jsonc` and adds the groomer to `groom-directory/groomers.json` with `"listed": false`.
Then repeat go-live steps 1-3 and 5 with that file and a new database.
Set `"listed": true` and redeploy the directory when they're ready to appear in the app.

## Development

```powershell
$env:DOGTAG_APP_MODE="groom"; pnpm dev
```

- Use a local MongoDB, `DEV_LOGIN=1` and `pnpm seed`.
- `pnpm exec tsx scripts/groom-simulate-app.ts http://localhost:3000` sends a test packet.
- Tests are in `tests/unit/groom/`; the relay test needs `mongod` on PATH.

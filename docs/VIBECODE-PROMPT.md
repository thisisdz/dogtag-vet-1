# VibeCode prompt - grooming bookings and vaccine sharing

Paste the block below into VibeCode for the DogTag app.
It assumes the app already stores the owner's pets and their DogTag vaccination `RecordArtifact` JSON (from vet claim links).
Adjust names if your app's screens differ.
The full contract is docs/GROOM-APP-API.md; paste that too if VibeCode needs more detail.

---

Add a **Grooming** feature to the DogTag app.

**Groomer list**
- New tab or screen "Grooming".
- Fetch `GET https://groomers.dogtagapp.com/v1/groomers`.
- Show each groomer's name, logo, address and phone as a card.
- Tapping a card opens that groomer, and every later call uses that groomer's `baseUrl`.

**Book**
1. Load services from `GET {baseUrl}/v1/booking/services`.
2. The owner picks a service and one of their pets.
3. Show a 14-day date strip. For the selected day, load `GET {baseUrl}/v1/booking/availability?serviceId=<id>&from=<start of day ISO>&to=<end of day ISO>` and show `slots[].startAt` as time buttons in the groomer's `timezone`.
4. On confirm, `POST {baseUrl}/v1/booking/book` with `{serviceId, startAt, client: {name, email, phone}, petName}` from the owner's profile.
5. Save `appointmentId`, `token` and `baseUrl` with the booking in local storage. The token is a secret: never show it or log it.
6. Show the booking under "My bookings".

**Share vaccinations (end-to-end encrypted)**
Install `tweetnacl` and `react-native-get-random-values`, and import the latter once at app start before tweetnacl is used.

Right after a successful booking, if the groomer's `acceptsVaccineRecords` is true, show the screen "Share vaccinations with {groomer}". It has:
- A checklist of the pet's DogTag vaccination records, all selected by default.
- "Add PDF" (document picker, PDF only, at most 5, 10 MB each), pre-filled with any vaccination certificate PDFs the app already has for this pet.
- A "Send securely" button, and a "Skip" link.

On "Send securely":
1. `GET {baseUrl}/v1/booking/vaccines/key` returns `{keyId, publicKey}` (publicKey is base64).
2. Build the packet:
   ```ts
   import nacl from "tweetnacl";
   const contentKey = nacl.randomBytes(32);
   const eph = nacl.box.keyPair();
   const keyNonce = nacl.randomBytes(24);
   const wrapped = concat(keyNonce, nacl.box(contentKey, keyNonce, b64decode(publicKey), eph.secretKey));
   const seal = (bytes: Uint8Array) => { const n = nacl.randomBytes(24); return concat(n, nacl.secretbox(bytes, n, contentKey)); };
   const envelope = {alg: "dogtag-groom-v1", recipientKeyId: keyId, ephemeralPublicKey: b64(eph.publicKey), wrappedKey: b64(wrapped)};
   const manifest = {
     v: 1,
     pet: {name, breed, dogTagIdDec},
     owner: {name, email, phone},
     records: selectedRecordArtifacts,        // the RecordArtifact JSON objects, unchanged
     files: pdfs.map(p => ({name: p.name, mimeType: "application/pdf", byteLength: p.bytes.length, sha256: sha256Hex(p.bytes)})),
     sentAt: new Date().toISOString(),
   };
   const sealedFiles = pdfs.map(p => seal(p.bytes));
   ```
   `sha256Hex` is the SHA-256 of the plaintext PDF bytes (expo-crypto `digest`), in lowercase hex.
3. Upload:
   - `POST {baseUrl}/v1/booking/appointments/{appointmentId}/vaccines?token={token}` with JSON `{envelope, manifest: b64(seal(utf8(JSON.stringify(manifest)))), files: sealedFiles.map(f => ({byteLength: f.length}))}`.
   - It returns `uploads[]`. For each upload, `PUT {baseUrl}{uploads[i].path}?token={token}` with header `Content-Type: application/octet-stream` and body = `sealedFiles[i]` raw bytes.
4. Show a progress bar per file. On error `409 stale_recipient_key`, re-fetch the key and redo steps 2-3 once.

Never send unencrypted vaccination data or PDFs anywhere, and never log them.

**Booking detail**
- Show the vaccine status from `GET {baseUrl}/v1/booking/appointments/{appointmentId}/vaccines?token={token}`:
  - `ready`: "Sent to groomer"
  - `picked_up`: "Received by groomer ✓"
  - `expired`: "Not opened - Send again"
  - 404: "Not shared - Share vaccinations"
- "Send again" and "Share vaccinations" reopen the share screen.
- Cancel uses the existing `POST {baseUrl}/v1/booking/appointments/{appointmentId}/cancel`.

Test against the pilot at `https://groom.dogtagapp.com` once it's live.

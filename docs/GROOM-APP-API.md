# DogTag Groom - app API

What the DogTag mobile app calls to list groomers, show their open times, book, and send a pet's vaccination records and PDFs to the groomer.
All endpoints are public (no sign-in) and JSON unless stated.
Errors are `{"error": {"code", "message"}}`.
`scripts/groom-simulate-app.ts` is a working reference client for every step below.

## 1. Groomer list

`GET https://groomers.dogtagapp.com/v1/groomers`

```json
{
  "groomers": [
    {
      "slug": "pilot",
      "baseUrl": "https://groom.dogtagapp.com",
      "name": "Happy Paws Grooming",
      "logoUrl": "https://...",
      "phone": "+1 555 0100",
      "email": "hello@happypaws.example",
      "addressLines": ["12 Main St", "Springfield, IL 62701"],
      "coordinates": {"lat": 39.8, "lng": -89.6},
      "timezone": "America/Chicago",
      "acceptsVaccineRecords": true
    }
  ]
}
```

Every call below goes to the chosen groomer's `baseUrl`.
A single groomer's card is also at `GET {baseUrl}/v1/groom/profile` (same fields, no `slug`).

## 2. Services and open times

These are the vet portal's existing booking endpoints.

- `GET {baseUrl}/v1/booking/services` returns `[{id, name, description?, durationMinutes, price?}]`.
- `GET {baseUrl}/v1/booking/availability?serviceId=...&from=<ISO>&to=<ISO>` returns `{slots: [{startAt, endAt}]}` (ISO instants, range at most 31 days).
  These are the times the groomer opened on their Availability page, minus booked and blocked times.

## 3. Book

`POST {baseUrl}/v1/booking/book`

```json
{"serviceId": "...", "startAt": "2026-12-20T15:00:00.000Z", "client": {"name": "Jordan Alvarez", "email": "jordan@example.com", "phone": "+1..."}, "petName": "Rex"}
```

- The response is `{appointmentId, status, ics, token}`.
- **Keep `token`.** It is the owner's credential for this booking, used for status, cancel, and the vaccine upload below.
- The optional signed `mobile` block (wallet and DogTag claim) works exactly as on vet portals; see docs/mobile-booking.md.

Status and cancel are unchanged:
- `GET /v1/booking/appointments/{appointmentId}?token=`
- `POST /v1/booking/appointments/{appointmentId}/cancel`

## 4. Send vaccination records and PDFs (end-to-end encrypted)

The groomer's browser holds the only key that can open these.
The server stores only ciphertext, and deletes it when the groomer opens it, or at the latest 7 days after it was sent and one day after the appointment, whichever comes first.

### 4a. Get the groomer's records key

`GET {baseUrl}/v1/booking/vaccines/key`

```json
{"alg": "dogtag-groom-v1", "keyId": "551b7854c8...", "publicKey": "<base64, 32 bytes>", "limits": {"maxFiles": 5, "maxFileBytes": 10485760}}
```

`404 not_configured` means the groomer hasn't set up a key yet (`acceptsVaccineRecords: false` in the profile).
Book anyway, and tell the owner the groomer can't receive records through the app yet.

### 4b. Seal (on the phone)

Use `tweetnacl` (`npm i tweetnacl`), the same library the portal uses, plus `react-native-get-random-values` for its random source.

1. `contentKey = nacl.randomBytes(32)` - new for every packet.
2. `eph = nacl.box.keyPair()`, `keyNonce = nacl.randomBytes(24)`.
3. `wrappedKey = base64(keyNonce || nacl.box(contentKey, keyNonce, groomerPublicKey, eph.secretKey))`.
4. Envelope:
   ```json
   {"alg": "dogtag-groom-v1", "recipientKeyId": "<keyId from 4a>", "ephemeralPublicKey": "<base64 eph.publicKey>", "wrappedKey": "..."}
   ```
5. Seal every payload as `seal(bytes) = nonce(24) || nacl.secretbox(bytes, nonce, contentKey)`, with a fresh `nonce = nacl.randomBytes(24)` each time.
6. The manifest is UTF-8 JSON, sealed with `seal`:

```json
{
  "v": 1,
  "pet": {"name": "Rex", "breed": "Beagle", "dogTagIdDec": "42"},
  "owner": {"name": "Jordan Alvarez", "email": "jordan@example.com", "phone": "+1..."},
  "records": [ /* DogTag RecordArtifact JSON exactly as the app holds it (from the vet claim link) */ ],
  "files": [
    {"name": "Rabies certificate.pdf", "mimeType": "application/pdf", "byteLength": 48213, "sha256": "<hex of the PLAINTEXT PDF>", "recordRoot": "0x... (optional)"}
  ],
  "sentAt": "2026-12-14T21:00:00Z"
}
```

Field rules:
- `files[i]` describes the i-th PDF you upload, in order.
- PDFs only, at most 5, and at most 10 MB each.
- Send every vaccination `RecordArtifact` the owner holds for this pet: the portal checks each against the ROAX chain.
- PDFs from DogTag vets carry their record root, so the portal marks them "Matches verified record". Any other PDF shows as "Owner-uploaded".

### 4c. Upload

1. Start the packet:
   ```http
   POST {baseUrl}/v1/booking/appointments/{appointmentId}/vaccines?token={token}
   Content-Type: application/json

   {"envelope": {...}, "manifest": "<base64 of seal(manifest JSON)>", "files": [{"byteLength": <length of seal(pdf_i)>}, ...]}
   ```
   It returns `201 {packetId, state, expiresAt, uploads: [{index, byteLength, path}]}`.
2. Upload each sealed PDF:
   ```http
   PUT {baseUrl}{uploads[i].path}?token={token}
   Content-Type: application/octet-stream

   <raw bytes of seal(pdf_i)>
   ```
   Each upload returns `{packetId, index, state}`. `state` becomes `ready` after the last file.

Rules:
- Sending again for the same booking replaces the earlier packet if the groomer hasn't opened it yet.
- Use this when the owner adds a document, or after a `stale_recipient_key` error.

Errors:

| Status | Code | What the app should do |
| --- | --- | --- |
| 401 | `unauthorized` | Wrong or missing `token`. |
| 404 | `not_found` | Unknown appointment, or this deployment isn't a groomer. |
| 409 | `stale_recipient_key` | The groomer replaced their key. Fetch 4a again, re-seal, and resend. |
| 409 | `appointment_closed` | The booking was cancelled or is completed. |
| 400 | `invalid_input` | Malformed body, or a file whose size differs from what step 1 declared. |
| 413 | `too_large` | A file is over 10 MB. |
| 503 | `relay_full` | Retry later. |
| 429 | `rate_limited` | Back off; `Retry-After` is set. |

### 4d. Status for the owner

`GET {baseUrl}/v1/booking/appointments/{appointmentId}/vaccines?token={token}` returns `{packetId, state, expiresAt, pickedUpAt?}`.

| `state` | Show the owner |
| --- | --- |
| `uploading` | Sending... |
| `ready` | Sent to the groomer |
| `picked_up` | Received by the groomer |
| `expired` | The groomer didn't open it in time - offer "Send again" |

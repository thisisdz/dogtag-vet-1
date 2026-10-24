import {afterAll, afterEach, beforeAll, describe, expect, it, vi} from "vitest";
import {randomUUID} from "node:crypto";
import mongoose from "mongoose";
import {PDFParse} from "pdf-parse";
import {startEphemeralMongod, stopEphemeralMongod, type EphemeralMongod} from "../helpers/ephemeralMongod";

/**
 * Vet-issued record delivery (clinic mode): a record that confirms on chain is emailed to its owner
 * once - claim link + QR + certificate PDF - and the link redeems through the same endpoint the
 * manual verification claims use. Plus the public certificate check (`/c/<code>`) and the staff
 * routes. Manual verification mode must be untouched.
 */
let appMode: "clinic" | "manual_verification" = "clinic";
vi.mock("@/lib/env", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/env")>();
  return {...actual, getServerEnv: () => ({...actual.getServerEnv(), DOGTAG_APP_MODE: appMode})};
});
vi.mock("@/auth", () => ({auth: vi.fn()}));
vi.mock("@/lib/mailer", () => ({sendMail: vi.fn(async () => "sent")}));

import {auth} from "@/auth";
import {sendMail, type SendMailParams} from "@/lib/mailer";
import {connectToDatabase} from "@/lib/db";
import {Staff} from "@/lib/models/Staff";
import {Client} from "@/lib/models/Client";
import {ClinicSettings} from "@/lib/models/ClinicSettings";
import {Pet} from "@/lib/models/Pet";
import {RecordArtifact, type RecordArtifactDoc} from "@/lib/models/RecordArtifact";
import {ArtifactExportSession} from "@/lib/models/ArtifactExportSession";
import {ManualVerificationRequest} from "@/lib/models/ManualVerificationRequest";
import {hashClaimToken} from "@/lib/manualVerification/claimToken";
import {deliverRecord, MAX_AUTO_ATTEMPTS, queueRecordDelivery, sweepRecordDeliveries} from "@/lib/records/delivery";
import {checkCertificate} from "@/lib/records/certificateCheck";
import {listRecordArtifactsForPet} from "@/lib/records/artifact";
import {POST as redeemPOST} from "@/app/v1/manual-verification/claims/[token]/redeem/route";
import {POST as deliveryPOST} from "@/app/api/records/[id]/delivery/route";
import {GET as certificateGET} from "@/app/api/records/[id]/certificate/route";

let ephemeral: EphemeralMongod;

beforeAll(async () => {
  ephemeral = await startEphemeralMongod("dogtag-vet-record-delivery");
  process.env.MONGODB_URI = ephemeral.uri;
  process.env.PUBLIC_BASE_URL = "https://vet.example.com";
  await connectToDatabase();
  await Promise.all([RecordArtifact.init(), ManualVerificationRequest.init()]);
}, 90_000);

afterAll(async () => {
  await mongoose.connection.close();
  await stopEphemeralMongod(ephemeral);
});

afterEach(async () => {
  appMode = "clinic";
  await Promise.all([
    Staff.deleteMany({}),
    Client.deleteMany({}),
    ClinicSettings.deleteMany({}),
    Pet.deleteMany({}),
    RecordArtifact.deleteMany({}),
    ArtifactExportSession.deleteMany({}),
    ManualVerificationRequest.deleteMany({}),
  ]);
  vi.mocked(sendMail).mockReset();
  vi.mocked(sendMail).mockResolvedValue("sent");
  vi.mocked(auth).mockReset();
});

const CONTRACT = "0x86d9ac6c094783e6a27d3bdbb6ef868060256c75";
const leaf = (keyPath: string, value: string) => ({keyPath, saltHex: `0x${"0".repeat(32)}`, tag: 1, value});

/** A vet-issued Rabies record for Biscuit, owned by Sam (with or without an email on file). */
async function activeRecord(opts: {ownerEmail?: string | null; validUntil?: string; status?: string} = {}): Promise<string> {
  await ClinicSettings.create({_id: "singleton", businessProfile: {name: "Riverside Animal Hospital", domain: "riverside.example"}});
  const clientId = randomUUID();
  await Client.create({clientId, name: "Sam Owner", ...(opts.ownerEmail === null ? {} : {email: opts.ownerEmail ?? "sam@example.com"}), searchKey: "sam"});
  const petId = randomUUID();
  await Pet.create({
    petId,
    name: "Biscuit",
    species: "Dog",
    microchip: {code: "985112345678901"},
    ownerClientIds: [clientId],
    primaryOwnerClientId: clientId,
    dogTag: {dogTagIdDec: "7", dogTagIdField: "7"},
    searchKey: "biscuit",
  });
  const recordId = randomUUID();
  await RecordArtifact.collection.insertOne({
    recordId,
    petId,
    dogTagIdField: "7",
    recordType: "VACCINATION",
    schemaId: "https://dogtag.io/schemas/vaccination/v1",
    schemaVersion: "1.0.0",
    protocolVersion: "1",
    root: `0x${randomUUID().replace(/-/g, "").padEnd(64, "c")}`,
    leaves: [
      leaf("issuer.name", "Riverside Animal Hospital"),
      leaf("authorizedVet", "Dr. Jane Doe (IL-VET-12345)"),
      leaf("targetDisease", "Rabies"),
      leaf("vaccineProductName", "Imrab 3"),
      leaf("vaccineManufacturer", "Boehringer Ingelheim"),
      leaf("batchLotNumber", "LOT-7781A"),
      leaf("vaccinationDate", "2026-10-01"),
      leaf("validFrom", "2026-10-01"),
      leaf("validUntil", opts.validUntil ?? "2099-09-30"),
    ],
    nonMaskable: [],
    obfuscatedLeafHashes: [],
    conformsTo: [],
    status: opts.status ?? "active",
    chain: {chainId: 135, contract: CONTRACT, operator: "0x1500000000000000000000000000000000005cda", txHash: `0x${"ab".repeat(32)}`, blockNumber: 42},
    createdAt: new Date(),
    updatedAt: new Date(),
  });
  return recordId;
}

const lastMail = (): SendMailParams => vi.mocked(sendMail).mock.calls.at(-1)![0];

function tokenFromEmail(): string {
  const match = /\/claim\/([0-9a-f]{32})/.exec(lastMail().text);
  if (!match) throw new Error("no claim link in email");
  return match[1]!;
}

const getRecord = (recordId: string) => RecordArtifact.findOne({recordId}).lean<RecordArtifactDoc>();

const redeem = (token: string) =>
  redeemPOST(new Request(`https://vet.example.com/v1/manual-verification/claims/${token}/redeem`, {method: "POST"}), {
    params: Promise.resolve({token}),
  });

async function signInStaff() {
  const staff = await Staff.create({email: "front@riverside.example", role: "owner"});
  vi.mocked(auth).mockResolvedValue({user: {staffId: staff.staffId, email: staff.email}} as never);
}

const staffDeliver = (recordId: string, mode: string) =>
  deliveryPOST(
    new Request(`https://vet.example.com/api/records/${recordId}/delivery`, {
      method: "POST",
      headers: {"Content-Type": "application/json"},
      body: JSON.stringify({mode}),
    }),
    {params: Promise.resolve({id: recordId})},
  );

describe("record delivery", () => {
  it("emails the owner once - claim link, QR and certificate PDF - even if the confirm route and the sweep race", async () => {
    const recordId = await activeRecord();
    await queueRecordDelivery(recordId);
    await Promise.all([deliverRecord(recordId, "auto"), deliverRecord(recordId, "auto"), sweepRecordDeliveries()]);

    expect(sendMail).toHaveBeenCalledTimes(1);
    const mail = lastMail();
    expect(mail.to).toBe("sam@example.com");
    expect(mail.subject).toBe("Biscuit's Rabies vaccination record from Riverside Animal Hospital");
    expect(mail.text).toContain("https://vet.example.com/claim/");
    expect(mail.text).toContain("The vaccination certificate is attached as a PDF.");
    expect(mail.html).toContain('src="cid:dogtag-record-claim-qr"');
    expect(mail.attachments?.[0]).toMatchObject({contentType: "image/png", cid: "dogtag-record-claim-qr"});
    const pdfAttachment = mail.attachments?.find((a) => a.contentType === "application/pdf");
    expect(pdfAttachment?.filename).toBe("biscuit-rabies-certificate.pdf");

    const pdf = Buffer.from(pdfAttachment!.content, "base64");
    const parser = new PDFParse({data: new Uint8Array(pdf)});
    const text = (await parser.getText()).text;
    await parser.destroy();
    expect(text).toContain("Biscuit");
    expect(text).toContain("LOT-7781A");
    expect(text).toContain("Dr. Jane Doe (IL-VET-12345)");

    const token = tokenFromEmail();
    const stored = await getRecord(recordId);
    expect(stored?.delivery).toMatchObject({state: "sent", sentTo: "sam@example.com", attempts: 1, tokenHash: hashClaimToken(token)});
    expect(JSON.stringify(stored)).not.toContain(token);
    // The PDF's QR opens this record's check page.
    expect(text).toContain(`https://vet.example.com/c/${stored!.certificateCode}`);
  });

  it("the worker sweep sends a queued record nobody confirmed from the browser", async () => {
    const recordId = await activeRecord();
    await queueRecordDelivery(recordId);
    expect(await sweepRecordDeliveries()).toMatchObject({checked: 1, sent: 1, failed: 0});
    expect(await sweepRecordDeliveries()).toMatchObject({checked: 0});
    expect(sendMail).toHaveBeenCalledTimes(1);
  });

  it("only queues once, and never records from before delivery existed", async () => {
    const legacy = await activeRecord();
    expect(await sweepRecordDeliveries()).toMatchObject({checked: 0});
    await queueRecordDelivery(legacy);
    await sweepRecordDeliveries();
    await queueRecordDelivery(legacy); // a second confirm must not re-queue a sent record
    expect(await sweepRecordDeliveries()).toMatchObject({checked: 0});
    expect(sendMail).toHaveBeenCalledTimes(1);
  });

  it("retries a failed send a few times, then waits for staff", async () => {
    const recordId = await activeRecord();
    vi.mocked(sendMail).mockResolvedValue("failed");
    await queueRecordDelivery(recordId);
    for (let i = 0; i < MAX_AUTO_ATTEMPTS + 2; i++) await sweepRecordDeliveries();
    expect(sendMail).toHaveBeenCalledTimes(MAX_AUTO_ATTEMPTS);
    expect((await getRecord(recordId))?.delivery).toMatchObject({state: "failed", attempts: MAX_AUTO_ATTEMPTS});
  });

  it("marks an owner with no email instead of retrying forever", async () => {
    const recordId = await activeRecord({ownerEmail: null});
    await queueRecordDelivery(recordId);
    await sweepRecordDeliveries();
    await sweepRecordDeliveries();
    expect(sendMail).not.toHaveBeenCalled();
    expect((await getRecord(recordId))?.delivery?.state).toBe("no_email");
  });

  it("redeems through the shared claim endpoint for a fresh /e export, repeatably", async () => {
    const recordId = await activeRecord();
    await deliverRecord(recordId, "email");
    const token = tokenFromEmail();

    const first = await redeem(token);
    expect(first.status).toBe(200);
    const body = await first.json();
    expect(body).toMatchObject({kind: "vaccination", petName: "Biscuit", ttlSecs: 600});
    expect(body.exportUrl).toMatch(/^https:\/\/vet\.example\.com\/e\/[0-9a-f]{32}$/);
    const session = await ArtifactExportSession.findOne({token: body.exportUrl.split("/e/")[1]}).lean();
    expect(session).toMatchObject({artifactType: "record", recordId});

    const second = await (await redeem(token)).json();
    expect(second.exportUrl).not.toBe(body.exportUrl);
    expect((await getRecord(recordId))?.delivery?.redeemCount).toBe(2);
  });

  it("refuses expired links and revoked records", async () => {
    const recordId = await activeRecord();
    await deliverRecord(recordId, "email");
    const token = tokenFromEmail();

    await RecordArtifact.updateOne({recordId}, {$set: {status: "revoked"}});
    const revoked = await redeem(token);
    expect(revoked.status).toBe(409);
    expect((await revoked.json()).error.code).toBe("not_ready");

    await RecordArtifact.updateOne({recordId}, {$set: {status: "active", "delivery.exp": 1}});
    const expired = await redeem(token);
    expect(expired.status).toBe(410);
    expect((await expired.json()).error.code).toBe("claim_expired");
  });

  it("staff Send again and Get link rotate the link - the old one stops working", async () => {
    const recordId = await activeRecord();
    await deliverRecord(recordId, "email");
    const emailed = tokenFromEmail();
    await signInStaff();

    const again = await staffDeliver(recordId, "email");
    expect(again.status).toBe(200);
    const againBody = await again.json();
    expect(againBody).toMatchObject({state: "sent", email: "sent", sentTo: "sam@example.com"});
    const resent = againBody.url.split("/claim/")[1];
    expect((await redeem(emailed)).status).toBe(404);

    const link = await staffDeliver(recordId, "link");
    const linkBody = await link.json();
    expect(linkBody.state).toBe("link_only");
    expect(sendMail).toHaveBeenCalledTimes(2); // Get link emails nothing
    expect((await redeem(resent)).status).toBe(404);
    expect((await redeem(linkBody.url.split("/claim/")[1])).status).toBe(200);

    expect((await staffDeliver(recordId, "fax")).status).toBe(400);
  });

  it("staff Email to owner explains a missing email address", async () => {
    const recordId = await activeRecord({ownerEmail: null});
    await signInStaff();
    const res = await staffDeliver(recordId, "email");
    expect(res.status).toBe(409);
    expect((await res.json()).error.code).toBe("no_email");
    expect((await staffDeliver(recordId, "link")).status).toBe(200);
  });

  it("keeps the claim hash out of staff record reads", async () => {
    const recordId = await activeRecord();
    await deliverRecord(recordId, "email");
    const [listed] = await listRecordArtifactsForPet((await getRecord(recordId))!.petId);
    expect(listed?.delivery?.state).toBe("sent");
    expect(listed?.delivery?.tokenHash).toBeUndefined();
  });

  it("serves the certificate PDF to staff for issued records only", async () => {
    const recordId = await activeRecord();
    await signInStaff();
    const get = (id: string) => certificateGET(new Request(`https://vet.example.com/api/records/${id}/certificate`), {params: Promise.resolve({id})});

    const res = await get(recordId);
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("application/pdf");
    expect(res.headers.get("Content-Disposition")).toContain("biscuit-rabies-certificate.pdf");
    expect(Buffer.from(await res.arrayBuffer()).subarray(0, 5).toString("ascii")).toBe("%PDF-");

    await RecordArtifact.updateOne({recordId}, {$set: {status: "draft"}});
    expect((await get(recordId)).status).toBe(400);
  });
});

describe("manual verification mode is untouched", () => {
  it("never queues or sends, and the staff route is off", async () => {
    appMode = "manual_verification";
    const recordId = await activeRecord();
    await queueRecordDelivery(recordId);
    expect((await getRecord(recordId))?.delivery).toBeUndefined();
    expect(await sweepRecordDeliveries()).toMatchObject({checked: 0});
    await signInStaff();
    expect((await staffDeliver(recordId, "email")).status).toBe(400);
    expect(sendMail).not.toHaveBeenCalled();
  });

  it("a clinic never queues a record that belongs to a manual verification request", async () => {
    const recordId = await activeRecord();
    await ManualVerificationRequest.create({
      kind: "vaccination",
      status: "approved",
      source: "app",
      requester: {email: "sam@example.com", name: "Sam"},
      petId: (await getRecord(recordId))!.petId,
      vaccination: {documentId: "d", documentSha256: "00", recordId},
    });
    await queueRecordDelivery(recordId);
    expect((await getRecord(recordId))?.delivery).toBeUndefined();
    expect((await deliverRecord(recordId, "email")).ok).toBe(false);
  });
});

describe("public certificate check", () => {
  async function issuedWithCode(opts: Parameters<typeof activeRecord>[0] = {}) {
    const recordId = await activeRecord(opts);
    await deliverRecord(recordId, "email");
    return (await getRecord(recordId))!.certificateCode!;
  }
  const chainSays = (valid: boolean) => async () => valid;

  it("shows a valid record with only the minimum - no owner details", async () => {
    const code = await issuedWithCode();
    expect(code).toMatch(/^[A-Za-z0-9_-]{22}$/);
    const check = await checkCertificate(code, chainSays(true));
    expect(check).toMatchObject({
      validity: "valid",
      chainChecked: true,
      petName: "Biscuit",
      vaccine: "Rabies",
      product: "Imrab 3",
      validFrom: "2026-10-01",
      validUntil: "2099-09-30",
      issuer: "Riverside Animal Hospital",
    });
    const shown = JSON.stringify(check);
    for (const secret of ["Sam Owner", "sam@example.com", "985112345678901", "LOT-7781A", "IL-VET-12345"]) expect(shown).not.toContain(secret);
  });

  it("shows Revoked when the chain no longer accepts the record, before this deployment syncs it", async () => {
    const code = await issuedWithCode();
    expect((await checkCertificate(code, chainSays(false)))?.validity).toBe("revoked");
  });

  it("shows Revoked for a record revoked here, and Expired past its validity", async () => {
    const code = await issuedWithCode();
    await RecordArtifact.updateOne({certificateCode: code}, {$set: {status: "revoked"}});
    expect((await checkCertificate(code, chainSays(true)))?.validity).toBe("revoked");

    await RecordArtifact.deleteMany({});
    await Promise.all([Client.deleteMany({}), Pet.deleteMany({}), ClinicSettings.deleteMany({})]);
    const old = await issuedWithCode({validUntil: "2020-01-01"});
    expect((await checkCertificate(old, chainSays(true)))?.validity).toBe("expired");
  });

  it("falls back to the last confirmed status when the chain can't be read", async () => {
    const code = await issuedWithCode();
    const check = await checkCertificate(code, async () => {
      throw new Error("rpc down");
    });
    expect(check).toMatchObject({validity: "valid", chainChecked: false});
  });

  it("knows nothing about unknown or malformed codes, or the claim token", async () => {
    const recordId = await activeRecord();
    await deliverRecord(recordId, "email");
    expect(await checkCertificate("A".repeat(22), chainSays(true))).toBeNull();
    expect(await checkCertificate("short", chainSays(true))).toBeNull();
    expect(await checkCertificate(tokenFromEmail(), chainSays(true))).toBeNull();
  });
});

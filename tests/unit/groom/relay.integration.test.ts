import {afterAll, afterEach, beforeAll, describe, expect, it, vi} from "vitest";
import {randomUUID} from "node:crypto";
import mongoose from "mongoose";
import {startEphemeralMongod, stopEphemeralMongod, type EphemeralMongod} from "../helpers/ephemeralMongod";

/**
 * Groom mode's encrypted vaccination relay, end to end through the REAL route handlers against an
 * ephemeral mongod: the app fetches the groomer's key, seals and uploads a packet; the groomer's
 * side lists, downloads and opens it (here in Node with the same packetCrypto module the browser
 * uses), then confirms pickup - after which no ciphertext remains. Also: the server never holds
 * anything it can open, tokens and modes are enforced, replacement and expiry delete ciphertext.
 */
let appMode: "clinic" | "groom" = "groom";
vi.mock("@/lib/env", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/env")>();
  return {...actual, getServerEnv: () => ({...actual.getServerEnv(), DOGTAG_APP_MODE: appMode})};
});
vi.mock("@/auth", () => ({auth: vi.fn()}));

import {auth} from "@/auth";
import {connectToDatabase} from "@/lib/db";
import {Appointment} from "@/lib/models/Appointment";
import {Staff, type StaffDoc, type StaffRole} from "@/lib/models/Staff";
import {GroomRecipientKey, VaccinePacket, VaccinePacketBlob} from "@/lib/models/Groom";
import {createEnvelope, fromBase64, generateRecipientKeyPair, openEnvelope, openPayload, sealPayload, sha256Hex, toBase64} from "@/lib/groom/packetCrypto";
import {sweepExpiredPackets} from "@/lib/groom/relay";
import {GET as getPublicKey} from "@/app/v1/booking/vaccines/key/route";
import {GET as getPacketStatus, POST as createPacket} from "@/app/v1/booking/appointments/[id]/vaccines/route";
import {PUT as putFile} from "@/app/v1/booking/appointments/[id]/vaccines/[packetId]/files/[index]/route";
import {GET as getStaffKey, POST as postStaffKey} from "@/app/api/groom/key/route";
import {GET as listPackets} from "@/app/api/groom/packets/route";
import {GET as getPacket} from "@/app/api/groom/packets/[id]/route";
import {GET as getPacketFile} from "@/app/api/groom/packets/[id]/files/[index]/route";
import {POST as pickup} from "@/app/api/groom/packets/[id]/pickup/route";
import {GET as getProfile} from "@/app/v1/groom/profile/route";

let ephemeral: EphemeralMongod;

beforeAll(async () => {
  ephemeral = await startEphemeralMongod("dogtag-groom-relay");
  process.env.MONGODB_URI = ephemeral.uri;
  await connectToDatabase();
  expect(mongoose.connection.port).toBe(ephemeral.port);
  await Promise.all([VaccinePacketBlob.init(), VaccinePacket.init(), GroomRecipientKey.init()]);
}, 90_000);

afterAll(async () => {
  await mongoose.connection.close();
  await stopEphemeralMongod(ephemeral);
});

afterEach(async () => {
  appMode = "groom";
  await Promise.all([
    Staff.deleteMany({}),
    Appointment.deleteMany({}),
    GroomRecipientKey.deleteMany({}),
    VaccinePacket.deleteMany({}),
    VaccinePacketBlob.deleteMany({}),
  ]);
});

const BASE = "https://groom.example.com";
let ipCounter = 0;
/** A distinct client IP per request keeps the per-IP public rate limits out of the way. */
function req(path: string, init: RequestInit = {}): Request {
  const headers = new Headers(init.headers);
  headers.set("x-forwarded-for", `10.0.${Math.floor(ipCounter / 250)}.${ipCounter++ % 250}`);
  return new Request(`${BASE}${path}`, {...init, headers});
}

async function signIn(role: StaffRole): Promise<StaffDoc> {
  const staff = (await Staff.create({email: `${role}-${randomUUID()}@example.com`, role})).toObject();
  vi.mocked(auth).mockResolvedValue({user: {staffId: staff.staffId, email: staff.email, role}} as never);
  return staff;
}

async function publishKey() {
  const pair = generateRecipientKeyPair();
  await signIn("owner");
  const res = await postStaffKey(req("/api/groom/key", {method: "POST", body: JSON.stringify({publicKey: toBase64(pair.publicKey)})}));
  expect(res.status).toBe(201);
  return pair;
}

async function makeAppointment(overrides: Record<string, unknown> = {}) {
  const startAt = Math.floor(Date.now() / 1000) + 3 * 86_400;
  const a = await Appointment.create({
    startAt,
    endAt: startAt + 3600,
    status: "confirmed",
    source: "mobile",
    clientName: "Jordan Alvarez",
    petName: "Rex",
    cancelToken: "tok-" + randomUUID(),
    ...overrides,
  });
  return a.toObject();
}

/** What the app does: fetch the key, seal the manifest + PDFs, POST, then PUT each file. */
async function appSends(appointmentId: string, token: string, pdfs: Uint8Array[]) {
  const keyRes = await getPublicKey(req("/v1/booking/vaccines/key"));
  expect(keyRes.status).toBe(200);
  const key = (await keyRes.json()) as {keyId: string; publicKey: string; alg: string};
  const {envelope, contentKey} = createEnvelope(fromBase64(key.publicKey));
  const manifest = {
    v: 1,
    pet: {name: "Rex", breed: "Beagle"},
    owner: {name: "Jordan Alvarez"},
    records: [],
    files: await Promise.all(
      pdfs.map(async (p, i) => ({name: `vaccine-${i}.pdf`, mimeType: "application/pdf", byteLength: p.length, sha256: await sha256Hex(p)})),
    ),
  };
  const sealedFiles = pdfs.map((p) => sealPayload(p, contentKey));
  const createRes = await createPacket(
    req(`/v1/booking/appointments/${appointmentId}/vaccines?token=${token}`, {
      method: "POST",
      headers: {"content-type": "application/json"},
      body: JSON.stringify({
        envelope,
        manifest: toBase64(sealPayload(new TextEncoder().encode(JSON.stringify(manifest)), contentKey)),
        files: sealedFiles.map((f) => ({byteLength: f.length})),
      }),
    }),
    {params: Promise.resolve({id: appointmentId})},
  );
  const created = (await createRes.json()) as {packetId: string; state: string; uploads: {index: number; path: string}[]};
  return {createRes, created, sealedFiles};
}

async function upload(appointmentId: string, token: string, packetId: string, index: number, data: Uint8Array) {
  return putFile(
    req(`/v1/booking/appointments/${appointmentId}/vaccines/${packetId}/files/${index}?token=${token}`, {
      method: "PUT",
      headers: {"content-type": "application/octet-stream"},
      body: data as BodyInit,
    }),
    {params: Promise.resolve({id: appointmentId, packetId, index: String(index)})},
  );
}

describe("groom vaccination relay", () => {
  it("app -> relay -> groomer's browser, then the ciphertext is gone", async () => {
    const pair = await publishKey();
    const appointment = await makeAppointment();
    const pdfA = new TextEncoder().encode("%PDF-1.7 rabies certificate");
    const pdfB = new Uint8Array(200_000).map((_, i) => (i * 7) % 256);

    const {createRes, created, sealedFiles} = await appSends(appointment.appointmentId, appointment.cancelToken!, [pdfA, pdfB]);
    expect(createRes.status).toBe(201);
    expect(created.state).toBe("uploading");
    expect(created.uploads.map((u) => u.path)).toEqual([0, 1].map((i) => `/v1/booking/appointments/${appointment.appointmentId}/vaccines/${created.packetId}/files/${i}`));

    expect((await upload(appointment.appointmentId, appointment.cancelToken!, created.packetId, 0, sealedFiles[0]!)).status).toBe(200);
    const last = await upload(appointment.appointmentId, appointment.cancelToken!, created.packetId, 1, sealedFiles[1]!);
    expect(await last.json()).toMatchObject({state: "ready"});

    // The server holds no plaintext: no stored byte run equals the PDF.
    const blobs = await VaccinePacketBlob.find({packetId: created.packetId}).lean();
    expect(blobs).toHaveLength(3);
    for (const b of blobs) expect(Buffer.from(b.data.buffer).includes(Buffer.from(pdfA))).toBe(false);

    // The app sees "ready".
    const statusRes = await getPacketStatus(req(`/v1/booking/appointments/${appointment.appointmentId}/vaccines?token=${appointment.cancelToken}`), {
      params: Promise.resolve({id: appointment.appointmentId}),
    });
    expect(await statusRes.json()).toMatchObject({state: "ready"});

    // Groomer: list, download, open with the browser-held secret key.
    await signIn("staff");
    const list = (await (await listPackets()).json()) as {packets: {packetId: string; state: string; appointment: {petName: string}}[]};
    expect(list.packets).toHaveLength(1);
    expect(list.packets[0]).toMatchObject({packetId: created.packetId, state: "ready", appointment: {petName: "Rex"}});

    const wire = (await (await getPacket(req(`/api/groom/packets/${created.packetId}`), {params: Promise.resolve({id: created.packetId})})).json()) as {
      envelope: Parameters<typeof openEnvelope>[0];
      manifest: string;
      fileCount: number;
    };
    expect(wire.fileCount).toBe(2);
    const contentKey = openEnvelope(wire.envelope, pair.secretKey)!;
    const manifest = JSON.parse(new TextDecoder().decode(openPayload(fromBase64(wire.manifest), contentKey)!));
    expect(manifest.pet).toEqual({name: "Rex", breed: "Beagle"});
    const fileRes = await getPacketFile(req(`/api/groom/packets/${created.packetId}/files/1`), {params: Promise.resolve({id: created.packetId, index: "1"})});
    const opened = openPayload(new Uint8Array(await fileRes.arrayBuffer()), contentKey)!;
    expect(Buffer.from(opened).equals(Buffer.from(pdfB))).toBe(true);

    // Pickup deletes every byte of ciphertext and keeps only the summary.
    const summary = {
      petName: "Rex",
      files: [
        {name: "vaccine-0.pdf", byteLength: pdfA.length, sha256: await sha256Hex(pdfA), check: "owner_uploaded"},
        {name: "vaccine-1.pdf", byteLength: pdfB.length, sha256: await sha256Hex(pdfB), check: "owner_uploaded"},
      ],
      vaccines: [],
    };
    const pickupRes = await pickup(req(`/api/groom/packets/${created.packetId}/pickup`, {method: "POST", body: JSON.stringify(summary)}), {
      params: Promise.resolve({id: created.packetId}),
    });
    expect(pickupRes.status).toBe(200);
    expect(await VaccinePacketBlob.countDocuments({packetId: created.packetId})).toBe(0);
    const stored = await VaccinePacket.findOne({packetId: created.packetId}).lean();
    expect(stored).toMatchObject({state: "picked_up", summary: {petName: "Rex"}});

    const after = await getPacketStatus(req(`/v1/booking/appointments/${appointment.appointmentId}/vaccines?token=${appointment.cancelToken}`), {
      params: Promise.resolve({id: appointment.appointmentId}),
    });
    expect(await after.json()).toMatchObject({state: "picked_up"});
    // A second pickup or download finds nothing.
    expect((await getPacket(req(`/api/groom/packets/${created.packetId}`), {params: Promise.resolve({id: created.packetId})})).status).toBe(409);
    expect((await getPacketFile(req("/x"), {params: Promise.resolve({id: created.packetId, index: "0"})})).status).toBe(410);
  });

  it("refuses a wrong token, a stale key, a wrong file size and a closed appointment", async () => {
    await publishKey();
    const appointment = await makeAppointment();
    const bad = await appSends(appointment.appointmentId, "wrong", [new Uint8Array([1])]);
    expect(bad.createRes.status).toBe(401);

    const ok = await appSends(appointment.appointmentId, appointment.cancelToken!, [new Uint8Array([1, 2, 3])]);
    expect(ok.createRes.status).toBe(201);
    expect((await upload(appointment.appointmentId, appointment.cancelToken!, ok.created.packetId, 0, new Uint8Array(5))).status).toBe(400);
    expect((await upload(appointment.appointmentId, appointment.cancelToken!, ok.created.packetId, 3, ok.sealedFiles[0]!)).status).toBe(400);
    expect((await upload(appointment.appointmentId, "wrong", ok.created.packetId, 0, ok.sealedFiles[0]!)).status).toBe(401);

    // The groomer rotates the key: a packet sealed to the old one is refused with a clear code.
    const {envelope} = createEnvelope(generateRecipientKeyPair().publicKey);
    const stale = await createPacket(
      req(`/v1/booking/appointments/${appointment.appointmentId}/vaccines?token=${appointment.cancelToken}`, {
        method: "POST",
        body: JSON.stringify({envelope, manifest: toBase64(new Uint8Array(64)), files: []}),
      }),
      {params: Promise.resolve({id: appointment.appointmentId})},
    );
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({error: {code: "stale_recipient_key"}});

    const cancelled = await makeAppointment({status: "cancelled"});
    expect((await appSends(cancelled.appointmentId, cancelled.cancelToken!, [])).createRes.status).toBe(409);
  });

  it("sending again replaces the unopened packet and deletes its ciphertext", async () => {
    await publishKey();
    const appointment = await makeAppointment();
    const first = await appSends(appointment.appointmentId, appointment.cancelToken!, []);
    expect(first.created.state).toBe("ready");
    const second = await appSends(appointment.appointmentId, appointment.cancelToken!, []);
    expect(second.createRes.status).toBe(201);
    expect(await VaccinePacket.findOne({packetId: first.created.packetId}).lean()).toMatchObject({state: "replaced"});
    expect(await VaccinePacketBlob.countDocuments({packetId: first.created.packetId})).toBe(0);
  });

  it("expired packets lose their ciphertext and can't be picked up", async () => {
    await publishKey();
    const appointment = await makeAppointment();
    const sent = await appSends(appointment.appointmentId, appointment.cancelToken!, []);
    await VaccinePacket.updateOne({packetId: sent.created.packetId}, {$set: {expiresAt: new Date(Date.now() - 1000)}});
    expect(await sweepExpiredPackets()).toBe(1);
    expect(await VaccinePacketBlob.countDocuments({packetId: sent.created.packetId})).toBe(0);
    await signIn("staff");
    const res = await pickup(req("/p", {method: "POST", body: JSON.stringify({files: [], vaccines: []})}), {params: Promise.resolve({id: sent.created.packetId})});
    expect(res.status).toBe(409);
  });

  it("only an owner can publish the records key; the app sees not_configured before that", async () => {
    expect((await getPublicKey(req("/v1/booking/vaccines/key"))).status).toBe(404);
    const profile = (await (await getProfile(req("/v1/groom/profile"))).json()) as {acceptsVaccineRecords: boolean};
    expect(profile.acceptsVaccineRecords).toBe(false);

    await signIn("staff");
    const pair = generateRecipientKeyPair();
    expect((await postStaffKey(req("/k", {method: "POST", body: JSON.stringify({publicKey: toBase64(pair.publicKey)})}))).status).toBe(403);
    vi.mocked(auth).mockResolvedValue(null as never);
    expect((await getStaffKey()).status).toBe(401);
    expect((await listPackets()).status).toBe(401);

    await publishKey();
    const rotated = await publishKey();
    const keys = await GroomRecipientKey.find({}).lean();
    expect(keys.filter((k) => k.active).map((k) => k.keyId)).toEqual([rotated.keyId]);
    expect(keys).toHaveLength(2);
  });

  it("every groom route is off outside groom mode", async () => {
    appMode = "clinic";
    expect((await getPublicKey(req("/v1/booking/vaccines/key"))).status).toBe(404);
    expect((await getProfile(req("/v1/groom/profile"))).status).toBe(404);
    expect((await listPackets()).status).toBe(404);
    const appointment = await makeAppointment();
    const {envelope} = createEnvelope(generateRecipientKeyPair().publicKey);
    const res = await createPacket(
      req(`/v1/booking/appointments/${appointment.appointmentId}/vaccines?token=${appointment.cancelToken}`, {
        method: "POST",
        body: JSON.stringify({envelope, manifest: toBase64(new Uint8Array(64)), files: []}),
      }),
      {params: Promise.resolve({id: appointment.appointmentId})},
    );
    expect(res.status).toBe(404);
  });
});

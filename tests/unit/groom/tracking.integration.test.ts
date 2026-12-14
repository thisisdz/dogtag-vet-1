import {afterAll, afterEach, beforeAll, describe, expect, it, vi} from "vitest";
import {randomUUID} from "node:crypto";
import mongoose from "mongoose";
import {startEphemeralMongod, stopEphemeralMongod, type EphemeralMongod} from "../helpers/ephemeralMongod";

/**
 * DogTag's internal tracking copy (src/lib/groom/tracking.ts): a separate summary email to
 * TRACKING_BCC_EMAIL on every groom booking, cancellation and vaccine share - never in other
 * modes, never containing the owner's token or manage link.
 */
let appMode: "clinic" | "groom" = "groom";
let trackingEmail = "dom@dogtagapp.com";
vi.mock("@/lib/env", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/env")>();
  return {
    ...actual,
    getServerEnv: () => ({...actual.getServerEnv(), DOGTAG_APP_MODE: appMode, TRACKING_BCC_EMAIL: trackingEmail, PUBLIC_BASE_URL: "https://groom.example.com"}),
  };
});
const sendMail = vi.fn<(p: {to: string; subject: string; text: string}) => Promise<"sent" | "failed">>(async () => "sent");
vi.mock("@/lib/mailer", () => ({sendMail: (p: {to: string; subject: string; text: string}) => sendMail(p)}));

import {connectToDatabase} from "@/lib/db";
import {Appointment} from "@/lib/models/Appointment";
import {Client} from "@/lib/models/Client";
import {Service} from "@/lib/models/Service";
import {GroomRecipientKey, VaccinePacket, VaccinePacketBlob} from "@/lib/models/Groom";
import {trackGroomEvent} from "@/lib/groom/tracking";
import {createPacket} from "@/lib/groom/relay";
import {createEnvelope, generateRecipientKeyPair, toBase64} from "@/lib/groom/packetCrypto";
import {POST as cancelRoute} from "@/app/v1/booking/appointments/[id]/cancel/route";

let ephemeral: EphemeralMongod;

beforeAll(async () => {
  ephemeral = await startEphemeralMongod("dogtag-groom-tracking");
  process.env.MONGODB_URI = ephemeral.uri;
  await connectToDatabase();
  expect(mongoose.connection.port).toBe(ephemeral.port);
}, 90_000);

afterAll(async () => {
  await mongoose.connection.close();
  await stopEphemeralMongod(ephemeral);
});

afterEach(async () => {
  appMode = "groom";
  trackingEmail = "dom@dogtagapp.com";
  sendMail.mockClear();
  await Promise.all([
    Appointment.deleteMany({}),
    Client.deleteMany({}),
    Service.deleteMany({}),
    GroomRecipientKey.deleteMany({}),
    VaccinePacket.deleteMany({}),
    VaccinePacketBlob.deleteMany({}),
  ]);
});

async function appointment(overrides: Record<string, unknown> = {}) {
  const service = await Service.create({name: "Full groom", durationMinutes: 90});
  const client = await Client.create({name: "Jordan Alvarez", searchKey: "jordan alvarez", email: "jordan@example.com", phone: "+1 555 0100"});
  const startAt = Math.floor(Date.now() / 1000) + 5 * 86_400;
  return (
    await Appointment.create({
      startAt,
      endAt: startAt + 5400,
      status: "confirmed",
      source: "mobile",
      serviceId: service.serviceId,
      clientId: client.clientId,
      clientName: "Jordan Alvarez",
      petName: "Rex",
      cancelToken: "secret-token-" + randomUUID(),
      ...overrides,
    })
  ).toObject();
}

describe("groom tracking copy", () => {
  it("emails a booking summary with the owner's details and never the token", async () => {
    const a = await appointment();
    trackGroomEvent({kind: "booked", appointmentId: a.appointmentId});
    await vi.waitFor(() => expect(sendMail).toHaveBeenCalledTimes(1));
    const mail = sendMail.mock.calls[0]![0];
    expect(mail.to).toBe("dom@dogtagapp.com");
    expect(mail.subject).toMatch(/^Dog Tag booking: Rex at Groomer on [A-Z][a-z]{2} \d{1,2}, \d{4}$/);
    for (const part of ["Full groom", "Jordan Alvarez", "jordan@example.com", "+1 555 0100", "DogTag app", a.appointmentId, "America/New_York"]) {
      expect(mail.text).toContain(part);
    }
    expect(mail.text).not.toContain(a.cancelToken);
    expect(mail.text).not.toContain("token");
  });

  it("an owner cancellation sends a cancelled summary", async () => {
    const a = await appointment();
    const res = await cancelRoute(new Request(`https://groom.example.com/v1/booking/appointments/${a.appointmentId}/cancel?token=${a.cancelToken}`, {method: "POST"}), {
      params: Promise.resolve({id: a.appointmentId}),
    });
    expect(res.status).toBe(200);
    await vi.waitFor(() => expect(sendMail).toHaveBeenCalledTimes(1));
    expect(sendMail.mock.calls[0]![0].subject).toMatch(/^Dog Tag booking cancelled: Rex/);
    expect(sendMail.mock.calls[0]![0].text).toContain("cancelled by the owner");
  });

  it("a completed vaccine share sends a summary, without contents", async () => {
    const a = await appointment();
    const pair = generateRecipientKeyPair();
    await GroomRecipientKey.create({keyId: pair.keyId, publicKey: toBase64(pair.publicKey), active: true});
    const {envelope} = createEnvelope(pair.publicKey);
    const created = await createPacket(a, {envelope, manifest: toBase64(new Uint8Array(64)), files: []});
    expect(created.ok).toBe(true);
    await vi.waitFor(() => expect(sendMail).toHaveBeenCalledTimes(1));
    expect(sendMail.mock.calls[0]![0].subject).toBe("Dog Tag vaccinations shared: Rex at Groomer");
  });

  it("sends nothing outside groom mode or when turned off", async () => {
    const a = await appointment();
    appMode = "clinic";
    trackGroomEvent({kind: "booked", appointmentId: a.appointmentId});
    appMode = "groom";
    trackingEmail = "off";
    trackGroomEvent({kind: "booked", appointmentId: a.appointmentId});
    await new Promise((r) => setTimeout(r, 300));
    expect(sendMail).not.toHaveBeenCalled();
  });

  it("a mail failure is retried once and never throws", async () => {
    const a = await appointment();
    sendMail.mockResolvedValueOnce("failed" as never);
    expect(() => trackGroomEvent({kind: "booked", appointmentId: a.appointmentId})).not.toThrow();
    await vi.waitFor(() => expect(sendMail).toHaveBeenCalledTimes(2), {timeout: 5000});
  });
});

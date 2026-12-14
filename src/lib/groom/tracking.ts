import "server-only";
import {getServerEnv} from "@/lib/env";
import {formatUnixSeconds} from "@/lib/format";
import {sendMail} from "@/lib/mailer";
import {getBookingSettings} from "@/lib/models/Availability";
import {Appointment, type AppointmentDoc} from "@/lib/models/Appointment";
import {Client, type ClientDoc} from "@/lib/models/Client";
import {getClinicSettings} from "@/lib/models/ClinicSettings";
import {Service, type ServiceDoc} from "@/lib/models/Service";

/**
 * DogTag's internal tracking copy (groom mode only, docs/GROOM-PORTAL.md "Tracking copy"). Every
 * booking, cancellation and vaccination share on a groom deployment sends a short summary to
 * TRACKING_BCC_EMAIL (default dom@dogtagapp.com; "off" disables it).
 *
 * This is a SEPARATE email, never a Bcc on the owner's confirmation: that confirmation carries
 * the booking's manage link, whose token is the owner's credential. The summary never contains
 * the token, a manage link, vaccination contents or keys.
 *
 * Fire and forget: `trackGroomEvent` never throws and the callers don't await it, so a mail or
 * database failure can never block, delay or fail a booking.
 */

export type GroomTrackingEvent =
  | {kind: "booked"; appointmentId: string}
  | {kind: "cancelled"; appointmentId: string; by: "owner" | "groomer"}
  | {kind: "vaccines_shared"; appointmentId: string; pdfCount: number};

export function trackingAddress(): string | null {
  const env = getServerEnv();
  if (env.DOGTAG_APP_MODE !== "groom") return null;
  const address = env.TRACKING_BCC_EMAIL.trim();
  if (!address || address.toLowerCase() === "off" || !address.includes("@")) return null;
  return address;
}

const SOURCE_LABEL: Record<string, string> = {mobile: "DogTag app", public_booking: "web booking page", staff: "groomer (portal)"};

/** Builds the subject and body. Exported for tests. */
export function buildTrackingEmail(
  event: GroomTrackingEvent,
  ctx: {groomerName: string; baseUrl?: string; timezone: string; appointment: AppointmentDoc; serviceName?: string; client?: Pick<ClientDoc, "email" | "phone"> | null},
): {subject: string; text: string} {
  const a = ctx.appointment;
  const when = formatUnixSeconds(a.startAt, ctx.timezone, true);
  const date = new Date(a.startAt * 1000).toLocaleDateString("en-US", {timeZone: ctx.timezone, month: "short", day: "numeric", year: "numeric"});
  const subject =
    event.kind === "booked"
      ? `Dog Tag booking: ${a.petName} at ${ctx.groomerName} on ${date}`
      : event.kind === "cancelled"
        ? `Dog Tag booking cancelled: ${a.petName} at ${ctx.groomerName} on ${date}`
        : `Dog Tag vaccinations shared: ${a.petName} at ${ctx.groomerName}`;
  const headline =
    event.kind === "booked"
      ? "New booking."
      : event.kind === "cancelled"
        ? `Booking cancelled by the ${event.by}.`
        : `The owner sent vaccination records${event.pdfCount ? ` and ${event.pdfCount} PDF${event.pdfCount === 1 ? "" : "s"}` : ""} (end-to-end encrypted; DogTag can't read them).`;
  const lines = [
    headline,
    "",
    `Groomer: ${ctx.groomerName}${ctx.baseUrl ? ` (${ctx.baseUrl})` : ""}`,
    `Service: ${ctx.serviceName ?? "-"}`,
    `Dog: ${a.petName}`,
    `When: ${when} (${ctx.timezone})`,
    `Owner: ${a.clientName}`,
    ctx.client?.email ? `Owner email: ${ctx.client.email}` : "",
    ctx.client?.phone ? `Owner phone: ${ctx.client.phone}` : "",
    `Booked via: ${SOURCE_LABEL[a.source] ?? a.source}`,
    `Appointment ID: ${a.appointmentId}`,
    "",
    "Internal DogTag tracking copy - not sent to the owner or the groomer.",
  ];
  return {subject, text: lines.filter((l, i, all) => l !== "" || (i > 0 && all[i - 1] !== "")).join("\n")};
}

async function send(event: GroomTrackingEvent): Promise<void> {
  const to = trackingAddress();
  if (!to) return;
  const appointment = await Appointment.findOne({appointmentId: event.appointmentId}).lean<AppointmentDoc>();
  if (!appointment) return;
  const [settings, booking, service, client] = await Promise.all([
    getClinicSettings(),
    getBookingSettings(),
    appointment.serviceId ? Service.findOne({serviceId: appointment.serviceId}).lean<ServiceDoc>() : null,
    appointment.clientId ? Client.findOne({clientId: appointment.clientId}).lean<ClientDoc>() : null,
  ]);
  const email = buildTrackingEmail(event, {
    groomerName: settings.businessProfile?.name || "Groomer",
    baseUrl: getServerEnv().PUBLIC_BASE_URL,
    timezone: booking.timezone,
    appointment,
    serviceName: service?.name,
    client,
  });
  if ((await sendMail({to, subject: email.subject, text: email.text})) === "failed") throw new Error("mail send failed");
}

/** Sends the tracking copy in the background, with one retry. Never throws, never awaited. */
export function trackGroomEvent(event: GroomTrackingEvent): void {
  if (!trackingAddress()) return;
  void (async () => {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        await send(event);
        return;
      } catch (error) {
        if (attempt === 1) console.error("[groom tracking] failed", event.kind, event.appointmentId, (error as Error).message);
        else await new Promise((r) => setTimeout(r, 2000));
      }
    }
  })();
}

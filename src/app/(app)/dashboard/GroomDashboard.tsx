import Link from "next/link";
import {PageHeader} from "@/components/shell/PageHeader";
import {Banner} from "@/components/ui/Banner";
import {DataTable} from "@/components/ui/DataTable";
import {StatusBadge, type StatusTone} from "@/components/ui/StatusBadge";
import {formatUnixSeconds} from "@/lib/format";
import {appointmentStatusLabel, appointmentStatusTone} from "@/lib/appointmentTone";
import {calendarRangeFor} from "@/lib/booking/calendarRange";
import {todayInTimeZone} from "@/lib/booking/dst";
import {connectToDatabase} from "@/lib/db";
import {getBookingSettings} from "@/lib/models/Availability";
import {Appointment, type AppointmentDoc} from "@/lib/models/Appointment";
import {Client} from "@/lib/models/Client";
import {AvailabilityRule} from "@/lib/models/Availability";
import {Service} from "@/lib/models/Service";
import {VaccinePacket, effectivePacketState, getActiveRecipientKey, type VaccinePacketDoc} from "@/lib/models/Groom";

type Row = AppointmentDoc & {vaccines: {tone: StatusTone; label: string}};

function vaccineBadge(packet: VaccinePacketDoc | undefined): {tone: StatusTone; label: string} {
  if (!packet) return {tone: "neutral", label: "None sent"};
  const state = effectivePacketState(packet);
  if (state === "ready") return {tone: "info", label: "Waiting to open"};
  if (state === "uploading") return {tone: "neutral", label: "Uploading"};
  if (state === "expired") return {tone: "warn", label: "Expired unopened"};
  const results = packet.summary?.vaccines.map((v) => v.result) ?? [];
  if (results.length === 0) return {tone: "info", label: "PDFs only"};
  if (results.every((r) => r === "valid")) return {tone: "ok", label: "All valid"};
  return {tone: "danger", label: "Check records"};
}

/** The dashboard for a groom deployment: today's bookings with each one's vaccination status, and
 * the setup steps a new groomer still has to finish. */
export async function GroomDashboard() {
  await connectToDatabase();
  const bookingSettings = await getBookingSettings();
  const timeZone = bookingSettings.timezone;
  const {fromUtc, toUtc} = calendarRangeFor(todayInTimeZone(timeZone), 1, timeZone);
  const [todays, upcomingCount, waitingCount, clientCount, key, ruleCount, serviceCount] = await Promise.all([
    Appointment.find({startAt: {$gte: fromUtc, $lt: toUtc}, status: {$ne: "cancelled"}}).sort({startAt: 1}).lean<AppointmentDoc[]>(),
    Appointment.countDocuments({startAt: {$gte: Math.floor(Date.now() / 1000)}, status: {$nin: ["cancelled", "no_show", "completed"]}}),
    VaccinePacket.countDocuments({state: "ready", expiresAt: {$gt: new Date()}}),
    Client.countDocuments(),
    getActiveRecipientKey(),
    AvailabilityRule.countDocuments(),
    Service.countDocuments({active: true, bookableOnline: true}),
  ]);
  const packets = await VaccinePacket.find({appointmentId: {$in: todays.map((a) => a.appointmentId)}, state: {$ne: "replaced"}})
    .sort({createdAt: -1})
    .lean<VaccinePacketDoc[]>();
  const latest = new Map<string, VaccinePacketDoc>();
  for (const p of packets) if (!latest.has(p.appointmentId)) latest.set(p.appointmentId, p);
  const rows: Row[] = todays.map((a) => ({...a, vaccines: vaccineBadge(latest.get(a.appointmentId))}));

  const setup = [
    {done: serviceCount > 0, label: "Add your grooming services", href: "/services"},
    {done: ruleCount > 0, label: "Set your weekly hours", href: "/availability"},
    {done: Boolean(key), label: "Create your records key", href: "/vaccines/key"},
  ].filter((s) => !s.done);

  return (
    <>
      <PageHeader title="Dashboard" description="Today's grooming bookings and vaccination records." />
      {setup.length > 0 && (
        <div className="mb-6">
          <Banner tone="warn" title="Finish setting up so owners can book you in the DogTag app">
            <ul className="mt-1 list-disc pl-5">
              {setup.map((s) => (
                <li key={s.href}>
                  <Link className="underline" href={s.href}>
                    {s.label}
                  </Link>
                </li>
              ))}
            </ul>
          </Banner>
        </div>
      )}
      <div className="mb-6 grid grid-cols-2 gap-4 lg:grid-cols-4">
        <Tile label="Today's appointments" value={todays.length} href="/calendar" />
        <Tile label="Upcoming" value={upcomingCount} href="/appointments" />
        <Tile label="Vaccine records waiting" value={waitingCount} href="/vaccines" />
        <Tile label="Clients" value={clientCount} href="/clients" />
      </div>
      <h2 className="mb-3 text-section-title text-ink">Today&apos;s schedule</h2>
      <DataTable
        columns={[
          {key: "when", header: "When", render: (a: Row) => formatUnixSeconds(a.startAt, timeZone)},
          {key: "client", header: "Client", render: (a: Row) => a.clientName},
          {key: "pet", header: "Pet", render: (a: Row) => a.petName},
          {key: "vaccines", header: "Vaccinations", render: (a: Row) => <StatusBadge tone={a.vaccines.tone} label={a.vaccines.label} />},
          {key: "status", header: "Status", render: (a: Row) => <StatusBadge tone={appointmentStatusTone[a.status]} label={appointmentStatusLabel[a.status]} />},
        ]}
        rows={rows}
        getRowKey={(a) => a.appointmentId}
        emptyMessage="Nothing on the schedule today."
      />
    </>
  );
}

function Tile({label, value, href}: {label: string; value: number; href: string}) {
  return (
    <Link href={href} className="card block p-4 hover:bg-surface-2">
      <p className="text-caption text-ink-muted">{label}</p>
      <p className="mt-1 text-page-title text-ink">{value}</p>
    </Link>
  );
}

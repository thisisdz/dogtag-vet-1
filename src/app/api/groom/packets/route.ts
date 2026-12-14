import {NextResponse} from "next/server";
import {connectToDatabase} from "@/lib/db";
import {Appointment, type AppointmentDoc} from "@/lib/models/Appointment";
import {VaccinePacket, effectivePacketState, type VaccinePacketDoc} from "@/lib/models/Groom";
import {Service, type ServiceDoc} from "@/lib/models/Service";
import {isGroomMode, sweepExpiredPackets} from "@/lib/groom/relay";
import {requireStaffSession} from "@/lib/staffApi";

/**
 * `GET /api/groom/packets` - the vaccine inbox: every packet still waiting (`ready`, `uploading`)
 * plus the last 90 days of picked-up and expired ones, newest appointment first, with the
 * appointment's client/pet/service/time for display.
 */
export async function GET() {
  if (!isGroomMode()) return NextResponse.json({error: {code: "not_found", message: "Groom mode only."}}, {status: 404});
  const {response} = await requireStaffSession();
  if (response) return response;

  await connectToDatabase();
  await sweepExpiredPackets();
  const since = new Date(Date.now() - 90 * 86_400_000);
  const packets = await VaccinePacket.find({
    state: {$ne: "replaced"},
    $or: [{state: {$in: ["uploading", "ready"]}}, {updatedAt: {$gte: since}}],
  })
    .sort({createdAt: -1})
    .limit(300)
    .lean<VaccinePacketDoc[]>();

  const appointmentIds = [...new Set(packets.map((p) => p.appointmentId))];
  const appointments = await Appointment.find({appointmentId: {$in: appointmentIds}}).lean<AppointmentDoc[]>();
  const byId = new Map(appointments.map((a) => [a.appointmentId, a]));
  const serviceIds = [...new Set(appointments.map((a) => a.serviceId).filter((s): s is string => Boolean(s)))];
  const services = await Service.find({serviceId: {$in: serviceIds}}).lean<ServiceDoc[]>();
  const serviceName = new Map(services.map((s) => [s.serviceId, s.name]));

  return NextResponse.json({
    packets: packets.map((p) => {
      const a = byId.get(p.appointmentId);
      return {
        packetId: p.packetId,
        appointmentId: p.appointmentId,
        state: effectivePacketState(p),
        recipientKeyId: p.recipientKeyId,
        fileCount: p.fileSizes.length,
        totalBytes: p.totalBytes,
        createdAt: p.createdAt,
        expiresAt: p.expiresAt,
        pickedUpAt: p.pickedUpAt,
        summary: p.summary,
        appointment: a
          ? {
              startAt: a.startAt,
              clientName: a.clientName,
              petName: a.petName,
              serviceName: a.serviceId ? serviceName.get(a.serviceId) : undefined,
              status: a.status,
            }
          : null,
      };
    }),
  });
}

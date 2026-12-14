import type {StatusTone} from "@/components/ui/StatusBadge";
import type {FileCheck, VaccineResult} from "@/lib/groom/analyze";

export function vaccineTone(result: VaccineResult): StatusTone {
  if (result === "valid") return "ok";
  if (result === "expired" || result === "revoked" || result === "not_verified") return "danger";
  return "warn";
}

export function fileTone(check: FileCheck): StatusTone {
  if (check === "matches_verified_record") return "ok";
  if (check === "hash_mismatch") return "danger";
  return "info";
}

export function formatAppointment(startAt?: number): string {
  if (!startAt) return "";
  return new Date(startAt * 1000).toLocaleString(undefined, {weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit"});
}

export function isoDay(startAt?: number, fallback = new Date()): string {
  const d = startAt ? new Date(startAt * 1000) : fallback;
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

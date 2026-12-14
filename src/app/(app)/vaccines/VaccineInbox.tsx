"use client";

import Link from "next/link";
import {useCallback, useEffect, useState} from "react";
import {Banner} from "@/components/ui/Banner";
import {Button} from "@/components/ui/controls";
import {StatusBadge} from "@/components/ui/StatusBadge";
import {useSnackbar} from "@/components/ui/Snackbar";
import {FILE_CHECK_LABEL, VACCINE_RESULT_LABEL, type AnalyzedVaccine} from "@/lib/groom/analyze";
import type {PickupSummary} from "@/lib/groom/manifest";
import {buildSummaryPdf} from "@/lib/groom/summaryPdf";
import {confirmPickup, openPacket, type OpenedPacket} from "@/lib/groom/browser/openPacket";
import {chooseSaveFolder, currentSaveFolderName, folderPickingSupported, safeName, saveFiles, savedFileName} from "@/lib/groom/browser/saveFolder";
import {listKeys, listRecords, putRecord, type StoredRecord} from "@/lib/groom/browser/store";
import {fileTone, formatAppointment, isoDay, vaccineTone} from "@/app/(app)/vaccines/statusTone";

interface InboxPacket {
  packetId: string;
  appointmentId: string;
  state: "uploading" | "ready" | "picked_up" | "expired";
  recipientKeyId: string;
  fileCount: number;
  totalBytes: number;
  createdAt: string;
  expiresAt: string;
  pickedUpAt?: string;
  summary?: PickupSummary;
  appointment: {startAt: number; clientName: string; petName: string; serviceName?: string; status: string} | null;
}

interface OpenResult {
  packet: OpenedPacket;
  savedTo: string;
}

const STATE_BADGE: Record<InboxPacket["state"], {tone: "ok" | "warn" | "info" | "neutral"; label: string}> = {
  ready: {tone: "info", label: "Waiting to open"},
  uploading: {tone: "neutral", label: "Still uploading"},
  picked_up: {tone: "ok", label: "Saved"},
  expired: {tone: "warn", label: "Expired unopened"},
};

export function VaccineInbox({groomerName}: {groomerName: string}) {
  const {show} = useSnackbar();
  const [packets, setPackets] = useState<InboxPacket[] | null>(null);
  const [keyIds, setKeyIds] = useState<Set<string>>(new Set());
  const [archived, setArchived] = useState<Set<string>>(new Set());
  const [folder, setFolder] = useState<string | null>(null);
  const [canPick, setCanPick] = useState(false);
  const [working, setWorking] = useState<string | null>(null);
  const [results, setResults] = useState<Record<string, OpenResult>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});

  const refresh = useCallback(async () => {
    const [res, keys, records, folderName] = await Promise.all([
      fetch("/api/groom/packets", {cache: "no-store"}),
      listKeys(),
      listRecords(),
      currentSaveFolderName(),
    ]);
    const body = res.ok ? ((await res.json()) as {packets: InboxPacket[]}) : {packets: []};
    setPackets(body.packets);
    setKeyIds(new Set(keys.map((k) => k.keyId)));
    setArchived(new Set(records.map((r) => r.packetId)));
    setFolder(folderName);
  }, []);

  useEffect(() => {
    setCanPick(folderPickingSupported());
    void refresh();
  }, [refresh]);

  async function pickFolder() {
    const name = await chooseSaveFolder();
    if (name) {
      setFolder(name);
      show(`Saving vaccination PDFs to "${name}".`, "ok");
    }
  }

  async function openAndSave(p: InboxPacket): Promise<boolean> {
    setWorking(p.packetId);
    setErrors((e) => ({...e, [p.packetId]: ""}));
    try {
      const opened = await openPacket(p.packetId);
      if (!opened.ok) {
        const f = opened.failure;
        const message =
          f.code === "no_key"
            ? "This computer doesn't have the key these records were sent to. Import your recovery file on the Records key page."
            : f.code === "cannot_open"
              ? "These records couldn't be unlocked with your key."
              : f.code === "bad_manifest"
                ? "The app sent records in a format the portal doesn't understand. Ask the owner to send them again."
                : f.message;
        setErrors((e) => ({...e, [p.packetId]: message}));
        return false;
      }
      const packet = opened.packet;
      const petName = packet.manifest.pet.name || p.appointment?.petName || "Pet";
      const day = isoDay(p.appointment?.startAt);
      const subfolder = `${safeName(petName, "Pet")}_${safeName(packet.manifest.owner?.name ?? p.appointment?.clientName ?? "", "owner")}`;

      const toSave: {name: string; data: Blob}[] = [];
      const storedFiles: StoredRecord["files"] = [];
      for (const f of packet.files) {
        if (!f.bytes) continue;
        const savedAs = savedFileName(petName, day, f.meta.name);
        const blob = new Blob([f.bytes as BlobPart], {type: "application/pdf"});
        toSave.push({name: savedAs, data: blob});
        storedFiles.push({name: f.meta.name, savedAs, byteLength: f.meta.byteLength, sha256: f.meta.sha256, check: f.meta.check, data: blob});
      }
      const checkedAt = new Date();
      const summaryBytes = await buildSummaryPdf({
        groomerName,
        petName,
        breed: packet.manifest.pet.breed,
        ownerName: packet.manifest.owner?.name ?? p.appointment?.clientName,
        appointment: [formatAppointment(p.appointment?.startAt), p.appointment?.serviceName].filter(Boolean).join(" - ") || undefined,
        receivedAt: new Date(p.createdAt).toLocaleString(),
        checkedAt: checkedAt.toLocaleString(),
        vaccines: packet.vaccines,
        files: packet.files.map((f) => f.meta),
      });
      toSave.push({name: `${safeName(petName, "Pet")}_${day}_Vaccination-check.pdf`, data: new Blob([summaryBytes as BlobPart], {type: "application/pdf"})});

      const outcome = await saveFiles(subfolder, toSave);
      await putRecord({
        packetId: p.packetId,
        appointmentId: p.appointmentId,
        appointmentStartAt: p.appointment?.startAt,
        serviceName: p.appointment?.serviceName,
        clientName: p.appointment?.clientName,
        petName,
        breed: packet.manifest.pet.breed,
        ownerName: packet.manifest.owner?.name,
        ownerEmail: packet.manifest.owner?.email,
        ownerPhone: packet.manifest.owner?.phone,
        receivedAt: checkedAt.toISOString(),
        files: storedFiles,
        vaccines: packet.vaccines,
      });

      // Only once every PDF is safely stored does the relay delete its copy.
      const allFiles = packet.files.every((f) => f.bytes);
      if (allFiles) await confirmPickup(p.packetId, packet.summary);
      else setErrors((e) => ({...e, [p.packetId]: "Some PDFs couldn't be downloaded. What arrived is saved; open it again to retry the rest."}));

      setResults((r) => ({...r, [p.packetId]: {packet, savedTo: outcome.where === "folder" ? outcome.folder : "Downloads"}}));
      await refresh();
      return allFiles;
    } catch (error) {
      setErrors((e) => ({...e, [p.packetId]: (error as Error).message}));
      return false;
    } finally {
      setWorking(null);
    }
  }

  async function openAll() {
    if (!packets) return;
    let saved = 0;
    for (const p of packets.filter((x) => x.state === "ready" && keyIds.has(x.recipientKeyId))) {
      if (await openAndSave(p)) saved++;
    }
    show(`Saved ${saved} vaccination packet${saved === 1 ? "" : "s"}.`, "ok");
  }

  if (!packets) return <p className="text-body text-ink-muted">Loading...</p>;

  const waiting = packets.filter((p) => p.state === "ready" || p.state === "uploading");
  const done = packets.filter((p) => p.state === "picked_up" || p.state === "expired");
  const noKeys = keyIds.size === 0;

  return (
    <div className="space-y-6">
      {noKeys && (
        <Banner tone="warn" title="This computer has no records key">
          Set one up (or import your recovery file) on the <Link className="underline" href="/vaccines/key">Records key</Link> page before opening records.
        </Banner>
      )}

      <section className="card flex flex-wrap items-center justify-between gap-3 p-4">
        <div className="text-body">
          <span className="text-ink-muted">PDFs are saved to: </span>
          <span className="font-medium text-ink">{folder ? `${folder} (folder on this computer)` : "your Downloads folder"}</span>
          {!canPick && <p className="text-caption text-ink-muted">To save into a folder you choose, use Chrome or Edge.</p>}
        </div>
        {canPick && (
          <Button variant="secondary" onClick={pickFolder}>
            {folder ? "Change folder" : "Choose folder"}
          </Button>
        )}
      </section>

      <section className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 className="text-section-title text-ink">Waiting ({waiting.length})</h2>
          {waiting.some((p) => p.state === "ready") && (
            <Button onClick={openAll} disabled={Boolean(working) || noKeys}>
              Open and save all
            </Button>
          )}
        </div>
        {waiting.length === 0 && <p className="text-body text-ink-muted">Nothing waiting. New records appear here when owners book in the DogTag app.</p>}
        {waiting.map((p) => (
          <PacketCard key={p.packetId} p={p}>
            <div className="flex flex-wrap items-center gap-3">
              <Button variant="secondary" onClick={() => openAndSave(p)} disabled={p.state !== "ready" || Boolean(working) || noKeys}>
                {working === p.packetId ? "Opening..." : "Open and save"}
              </Button>
              <span className="text-caption text-ink-muted">Deleted from DogTag unopened on {new Date(p.expiresAt).toLocaleDateString()}</span>
            </div>
            {errors[p.packetId] && <p className="text-body text-danger">{errors[p.packetId]}</p>}
          </PacketCard>
        ))}
      </section>

      <section className="space-y-3">
        <h2 className="text-section-title text-ink">Recently received</h2>
        {done.length === 0 && <p className="text-body text-ink-muted">None yet.</p>}
        {done.map((p) => (
          <PacketCard key={p.packetId} p={p}>
            {results[p.packetId] ? (
              <OpenedDetail result={results[p.packetId]!} />
            ) : (
              p.summary && <SummaryDetail summary={p.summary} />
            )}
            {p.state === "picked_up" && !archived.has(p.packetId) && (
              <p className="text-caption text-ink-muted">Opened on another computer - its files are saved there.</p>
            )}
            {p.state === "expired" && <p className="text-caption text-ink-muted">Not opened within 7 days, so DogTag deleted it. The owner can send it again from the app.</p>}
          </PacketCard>
        ))}
      </section>
    </div>
  );
}

function PacketCard({p, children}: {p: InboxPacket; children: React.ReactNode}) {
  const badge = STATE_BADGE[p.state];
  return (
    <article className="card space-y-3 p-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <p className="text-body font-medium text-ink">
            {p.summary?.petName ?? p.appointment?.petName ?? "Pet"}
            {p.appointment?.clientName ? <span className="font-normal text-ink-muted"> - {p.appointment.clientName}</span> : null}
          </p>
          <p className="text-caption text-ink-muted">
            {[formatAppointment(p.appointment?.startAt), p.appointment?.serviceName, `${p.fileCount} PDF${p.fileCount === 1 ? "" : "s"}`].filter(Boolean).join(" · ")}
            {p.appointment && (
              <>
                {" · "}
                <Link className="underline" href={`/appointments/${encodeURIComponent(p.appointmentId)}`}>
                  Appointment
                </Link>
              </>
            )}
          </p>
        </div>
        <StatusBadge tone={badge.tone} label={badge.label} />
      </div>
      {children}
    </article>
  );
}

function VaccineRows({vaccines}: {vaccines: Pick<AnalyzedVaccine, "name" | "validUntil" | "result" | "reason">[]}) {
  if (vaccines.length === 0) return <p className="text-caption text-ink-muted">No DogTag vaccination records were sent - only PDFs.</p>;
  return (
    <ul className="divide-y divide-border">
      {vaccines.map((v, i) => (
        <li key={i} className="flex flex-wrap items-center justify-between gap-2 py-1.5">
          <span className="text-body text-ink">
            {v.name}
            {v.validUntil && <span className="text-caption text-ink-muted"> · valid until {v.validUntil}</span>}
            {v.reason && <span className="block text-caption text-danger">{v.reason}</span>}
          </span>
          <StatusBadge tone={vaccineTone(v.result)} label={VACCINE_RESULT_LABEL[v.result]} />
        </li>
      ))}
    </ul>
  );
}

function SummaryDetail({summary}: {summary: PickupSummary}) {
  return (
    <div className="space-y-2">
      <VaccineRows vaccines={summary.vaccines} />
      <ul className="space-y-1">
        {summary.files.map((f, i) => (
          <li key={i} className="flex flex-wrap items-center justify-between gap-2 text-body">
            <span className="text-ink">{f.name}</span>
            <StatusBadge tone={fileTone(f.check)} label={FILE_CHECK_LABEL[f.check]} />
          </li>
        ))}
      </ul>
    </div>
  );
}

function OpenedDetail({result}: {result: OpenResult}) {
  return (
    <div className="space-y-2">
      <VaccineRows vaccines={result.packet.vaccines} />
      <ul className="space-y-1">
        {result.packet.files.map((f) => (
          <li key={f.meta.index} className="flex flex-wrap items-center justify-between gap-2 text-body">
            <span className="text-ink">{f.meta.name}</span>
            <StatusBadge tone={fileTone(f.meta.check)} label={FILE_CHECK_LABEL[f.meta.check]} />
          </li>
        ))}
      </ul>
      <p className="text-caption text-ok">Saved to {result.savedTo}, with a vaccination check summary PDF.</p>
    </div>
  );
}

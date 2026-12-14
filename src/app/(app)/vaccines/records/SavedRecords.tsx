"use client";

import {useCallback, useEffect, useMemo, useState} from "react";
import {Button, Input, Select} from "@/components/ui/controls";
import {StatusBadge} from "@/components/ui/StatusBadge";
import {useSnackbar} from "@/components/ui/Snackbar";
import {FILE_CHECK_LABEL, VACCINE_RESULT_LABEL} from "@/lib/groom/analyze";
import {buildSummaryPdf} from "@/lib/groom/summaryPdf";
import {buildZip} from "@/lib/groom/zip";
import {safeName, saveFiles} from "@/lib/groom/browser/saveFolder";
import {deleteRecord, downloadBlob, listRecords, type StoredRecord} from "@/lib/groom/browser/store";
import {fileTone, formatAppointment, isoDay, vaccineTone} from "@/app/(app)/vaccines/statusTone";

function keepUntil(record: StoredRecord, years: number): Date {
  const base = record.appointmentStartAt ? new Date(record.appointmentStartAt * 1000) : new Date(record.receivedAt);
  const d = new Date(base);
  d.setFullYear(d.getFullYear() + years);
  return d;
}

function folderFor(r: StoredRecord): string {
  return `${safeName(r.petName, "Pet")}_${safeName(r.ownerName ?? r.clientName ?? "", "owner")}`;
}

async function summaryFor(r: StoredRecord, groomerName: string): Promise<Blob> {
  const bytes = await buildSummaryPdf({
    groomerName,
    petName: r.petName,
    breed: r.breed,
    ownerName: r.ownerName ?? r.clientName,
    appointment: [formatAppointment(r.appointmentStartAt), r.serviceName].filter(Boolean).join(" - ") || undefined,
    receivedAt: new Date(r.receivedAt).toLocaleString(),
    checkedAt: new Date(r.receivedAt).toLocaleString(),
    vaccines: r.vaccines,
    files: r.files,
  });
  return new Blob([bytes as BlobPart], {type: "application/pdf"});
}

export function SavedRecords({isOwner, initialRetentionYears, groomerName}: {isOwner: boolean; initialRetentionYears: number; groomerName: string}) {
  const {show} = useSnackbar();
  const [records, setRecords] = useState<StoredRecord[] | null>(null);
  const [query, setQuery] = useState("");
  const [years, setYears] = useState(initialRetentionYears);
  const [busy, setBusy] = useState(false);

  const refresh = useCallback(async () => {
    const all = await listRecords();
    all.sort((a, b) => (b.appointmentStartAt ?? 0) - (a.appointmentStartAt ?? 0));
    setRecords(all);
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!records) return [];
    if (!q) return records;
    return records.filter((r) => [r.petName, r.ownerName, r.clientName, r.breed].some((v) => v?.toLowerCase().includes(q)));
  }, [records, query]);

  async function saveRetention(next: number) {
    setYears(next);
    const res = await fetch("/api/groom/settings", {method: "PUT", headers: {"Content-Type": "application/json"}, body: JSON.stringify({retentionYears: next})});
    show(res.ok ? `Records are now kept for ${next} year${next === 1 ? "" : "s"}.` : "Only the account owner can change this.", res.ok ? "ok" : "danger");
  }

  async function downloadAll() {
    if (!records?.length) return;
    setBusy(true);
    try {
      const entries = [];
      for (const r of records) {
        const folder = folderFor(r);
        for (const f of r.files) entries.push({path: `${folder}/${f.savedAs}`, data: new Uint8Array(await f.data.arrayBuffer()), modified: new Date(r.receivedAt)});
        const summary = await summaryFor(r, groomerName);
        entries.push({path: `${folder}/${safeName(r.petName, "Pet")}_${isoDay(r.appointmentStartAt, new Date(r.receivedAt))}_Vaccination-check.pdf`, data: new Uint8Array(await summary.arrayBuffer()), modified: new Date(r.receivedAt)});
      }
      const zip = buildZip(entries);
      downloadBlob(new Blob([zip as BlobPart], {type: "application/zip"}), `dogtag-vaccination-records-${new Date().toISOString().slice(0, 10)}.zip`);
    } finally {
      setBusy(false);
    }
  }

  async function saveAgain(r: StoredRecord) {
    const outcome = await saveFiles(folderFor(r), r.files.map((f) => ({name: f.savedAs, data: f.data})));
    show(outcome.where === "folder" ? `Saved to ${outcome.folder}.` : "Downloaded.", "ok");
  }

  async function discard(r: StoredRecord) {
    if (!window.confirm(`Remove ${r.petName}'s records from this browser? Copies already saved to your folder are not touched.`)) return;
    await deleteRecord(r.packetId);
    await refresh();
  }

  if (!records) return <p className="text-body text-ink-muted">Loading...</p>;
  const now = Date.now();

  return (
    <div className="space-y-6">
      <section className="card flex flex-wrap items-end justify-between gap-4 p-4">
        <label className="text-body text-ink">
          Keep records for
          <Select className="mt-1 w-40" value={years} onChange={(e) => void saveRetention(Number(e.target.value))} disabled={!isOwner} aria-label="Retention period">
            {[1, 2, 3, 4, 5, 6, 7, 10].map((n) => (
              <option key={n} value={n}>
                {n} year{n === 1 ? "" : "s"}
              </option>
            ))}
          </Select>
          <span className="mt-1 block text-caption text-ink-muted">After the appointment date. Check the rule that applies to your business.</span>
        </label>
        <div className="flex flex-wrap gap-2">
          <Input placeholder="Search pet or owner" value={query} onChange={(e) => setQuery(e.target.value)} aria-label="Search records" />
          <Button variant="secondary" onClick={downloadAll} disabled={busy || records.length === 0}>
            {busy ? "Preparing..." : "Download all (zip)"}
          </Button>
        </div>
      </section>

      {records.length === 0 && (
        <p className="text-body text-ink-muted">No records on this computer yet. Open packets from the Vaccine inbox to save them here.</p>
      )}

      <ul className="space-y-3">
        {filtered.map((r) => {
          const until = keepUntil(r, years);
          const canDiscard = until.getTime() < now;
          return (
            <li key={r.packetId} className="card space-y-3 p-4">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div>
                  <p className="text-body font-medium text-ink">
                    {r.petName}
                    {r.breed && <span className="font-normal text-ink-muted"> ({r.breed})</span>}
                    <span className="font-normal text-ink-muted"> - {r.ownerName ?? r.clientName ?? "Owner"}</span>
                  </p>
                  <p className="text-caption text-ink-muted">
                    {[formatAppointment(r.appointmentStartAt), r.serviceName, `received ${new Date(r.receivedAt).toLocaleDateString()}`].filter(Boolean).join(" · ")}
                  </p>
                  <p className="text-caption text-ink-muted">Keep until {until.toLocaleDateString()}</p>
                </div>
                <div className="flex flex-wrap gap-2">
                  <Button size="sm" variant="secondary" onClick={() => void saveAgain(r)}>
                    Save to folder again
                  </Button>
                  <Button size="sm" variant="secondary" onClick={async () => downloadBlob(await summaryFor(r, groomerName), `${safeName(r.petName, "Pet")}_Vaccination-check.pdf`)}>
                    Summary PDF
                  </Button>
                  {canDiscard && (
                    <Button size="sm" variant="ghost" onClick={() => void discard(r)}>
                      Remove (past retention)
                    </Button>
                  )}
                </div>
              </div>
              {r.vaccines.length > 0 && (
                <ul className="flex flex-wrap gap-2">
                  {r.vaccines.map((v, i) => (
                    <li key={i}>
                      <StatusBadge tone={vaccineTone(v.result)} label={`${v.name}: ${VACCINE_RESULT_LABEL[v.result]}${v.validUntil ? ` (to ${v.validUntil})` : ""}`} />
                    </li>
                  ))}
                </ul>
              )}
              <ul className="space-y-1">
                {r.files.map((f, i) => (
                  <li key={i} className="flex flex-wrap items-center justify-between gap-2">
                    <button type="button" className="text-left text-body text-ink underline" onClick={() => downloadBlob(f.data, f.savedAs)}>
                      {f.savedAs}
                    </button>
                    <StatusBadge tone={fileTone(f.check)} label={FILE_CHECK_LABEL[f.check]} />
                  </li>
                ))}
              </ul>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

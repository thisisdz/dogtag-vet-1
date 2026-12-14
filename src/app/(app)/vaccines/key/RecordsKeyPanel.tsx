"use client";

import {useCallback, useEffect, useState} from "react";
import {Banner} from "@/components/ui/Banner";
import {Button, Input} from "@/components/ui/controls";
import {StatusBadge} from "@/components/ui/StatusBadge";
import {useSnackbar} from "@/components/ui/Snackbar";
import {generateRecipientKeyPair, toBase64} from "@/lib/groom/packetCrypto";
import {
  buildRecoveryFile,
  downloadBlob,
  listKeys,
  putKey,
  readRecoveryFile,
  requestPersistentStorage,
  type StoredKey,
} from "@/lib/groom/browser/store";

interface ServerKeys {
  active: {keyId: string; publicKey: string; createdAt: string} | null;
  history: {keyId: string; active: boolean; createdAt: string; retiredAt?: string}[];
}

const MIN_PASSPHRASE = 10;

export function RecordsKeyPanel({isOwner}: {isOwner: boolean}) {
  const {show} = useSnackbar();
  const [server, setServer] = useState<ServerKeys | null>(null);
  const [local, setLocal] = useState<StoredKey[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [passphrase, setPassphrase] = useState("");
  const [confirm, setConfirm] = useState("");
  const [mode, setMode] = useState<"idle" | "create" | "backup" | "import">("idle");
  const [importFile, setImportFile] = useState<File | null>(null);

  const refresh = useCallback(async () => {
    const [res, keys] = await Promise.all([fetch("/api/groom/key", {cache: "no-store"}), listKeys()]);
    setServer(res.ok ? ((await res.json()) as ServerKeys) : {active: null, history: []});
    setLocal(keys);
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  if (!server || !local) return <p className="text-body text-ink-muted">Loading...</p>;

  const activeId = server.active?.keyId;
  const hasActive = Boolean(activeId && local.some((k) => k.keyId === activeId));
  const passphraseOk = passphrase.length >= MIN_PASSPHRASE && passphrase === confirm;

  async function createKey() {
    if (!passphraseOk) return;
    setBusy(true);
    try {
      const pair = generateRecipientKeyPair();
      const stored: StoredKey = {
        keyId: pair.keyId,
        publicKey: toBase64(pair.publicKey),
        secretKey: toBase64(pair.secretKey),
        createdAt: new Date().toISOString(),
      };
      await putKey(stored);
      await requestPersistentStorage();
      // Backup first, publish second: the app can't seal to a key nobody can recover.
      const keyring = [...(local ?? []), stored];
      downloadBlob(await buildRecoveryFile(keyring, passphrase), `dogtag-groom-recovery-${stored.keyId.slice(0, 8)}.json`);
      const res = await fetch("/api/groom/key", {
        method: "POST",
        headers: {"Content-Type": "application/json"},
        body: JSON.stringify({publicKey: stored.publicKey}),
      });
      if (!res.ok) throw new Error((await res.json().catch(() => null))?.error?.message ?? "Could not publish the key.");
      show("Records key created. Keep the recovery file somewhere safe.", "ok");
      setMode("idle");
      setPassphrase("");
      setConfirm("");
      await refresh();
    } catch (error) {
      show((error as Error).message, "danger");
    } finally {
      setBusy(false);
    }
  }

  async function backup() {
    if (!passphraseOk || !local?.length) return;
    setBusy(true);
    try {
      downloadBlob(await buildRecoveryFile(local, passphrase), `dogtag-groom-recovery-${new Date().toISOString().slice(0, 10)}.json`);
      show("Recovery file downloaded.", "ok");
      setMode("idle");
      setPassphrase("");
      setConfirm("");
    } finally {
      setBusy(false);
    }
  }

  async function importKeys() {
    if (!importFile || !passphrase) return;
    setBusy(true);
    try {
      const keys = await readRecoveryFile(await importFile.text(), passphrase);
      for (const key of keys) await putKey(key);
      await requestPersistentStorage();
      show(`Imported ${keys.length} key${keys.length === 1 ? "" : "s"}.`, "ok");
      setMode("idle");
      setPassphrase("");
      setImportFile(null);
      await refresh();
    } catch (error) {
      const code = (error as Error).message;
      show(code === "wrong_passphrase" ? "That passphrase doesn't open this recovery file." : "That isn't a DogTag Groom recovery file.", "danger");
    } finally {
      setBusy(false);
    }
  }

  const passphraseFields = (
    <div className="grid gap-3 sm:grid-cols-2">
      <label className="block text-body text-ink">
        Passphrase
        <Input type="password" autoComplete="new-password" value={passphrase} onChange={(e) => setPassphrase(e.target.value)} className="mt-1 w-full" />
      </label>
      <label className="block text-body text-ink">
        Repeat passphrase
        <Input type="password" autoComplete="new-password" value={confirm} onChange={(e) => setConfirm(e.target.value)} className="mt-1 w-full" />
      </label>
      <p className="text-caption text-ink-muted sm:col-span-2">
        At least {MIN_PASSPHRASE} characters. The recovery file is locked with it - without both, records sent to this key can&apos;t be opened.
      </p>
    </div>
  );

  return (
    <div className="max-w-3xl space-y-6">
      {!activeId && (
        <Banner tone="warn" title="Owners can't send vaccination records yet">
          Create a records key so the DogTag app can send records to you.{!isOwner && " Ask the account owner to do this."}
        </Banner>
      )}
      {activeId && !hasActive && (
        <Banner tone="warn" title="This computer can't open vaccination records">
          Import your recovery file below to open records on this computer.
        </Banner>
      )}

      <section className="card space-y-4 p-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 className="text-section-title text-ink">This computer</h2>
          {activeId ? (
            hasActive ? <StatusBadge tone="ok" label="Can open records" /> : <StatusBadge tone="warn" label="Key not on this computer" />
          ) : (
            <StatusBadge tone="neutral" label="No key yet" />
          )}
        </div>
        <dl className="grid gap-2 text-body sm:grid-cols-[180px_1fr]">
          <dt className="text-ink-muted">Current key</dt>
          <dd className="font-mono text-caption text-ink">{activeId ?? "-"}</dd>
          <dt className="text-ink-muted">Keys on this computer</dt>
          <dd className="text-ink">{local.length}</dd>
        </dl>
        <div className="flex flex-wrap gap-2">
          {isOwner && !activeId && (
            <Button onClick={() => setMode("create")} disabled={busy}>
              Create records key
            </Button>
          )}
          {local.length > 0 && (
            <Button variant="secondary" onClick={() => setMode("backup")} disabled={busy}>
              Download recovery file
            </Button>
          )}
          <Button variant="secondary" onClick={() => setMode("import")} disabled={busy}>
            Import recovery file
          </Button>
          {isOwner && activeId && hasActive && (
            <Button variant="ghost" onClick={() => setMode("create")} disabled={busy}>
              Replace key
            </Button>
          )}
        </div>
      </section>

      {mode === "create" && (
        <section className="card space-y-4 p-5">
          <h2 className="text-section-title text-ink">{activeId ? "Replace the records key" : "Create the records key"}</h2>
          <p className="text-body text-ink-muted">
            Your browser makes the key. A recovery file (locked with your passphrase) downloads first - keep it somewhere safe, off this computer.
            {activeId && " Records already sent to the old key can still be opened: the recovery file contains every key on this computer."}
          </p>
          {passphraseFields}
          <div className="flex gap-2">
            <Button onClick={createKey} disabled={!passphraseOk || busy}>
              {busy ? "Working..." : "Create key and download recovery file"}
            </Button>
            <Button variant="ghost" onClick={() => setMode("idle")}>
              Cancel
            </Button>
          </div>
        </section>
      )}

      {mode === "backup" && (
        <section className="card space-y-4 p-5">
          <h2 className="text-section-title text-ink">Download a recovery file</h2>
          <p className="text-body text-ink-muted">Contains every key on this computer, locked with the passphrase you choose now.</p>
          {passphraseFields}
          <div className="flex gap-2">
            <Button onClick={backup} disabled={!passphraseOk || busy}>
              Download
            </Button>
            <Button variant="ghost" onClick={() => setMode("idle")}>
              Cancel
            </Button>
          </div>
        </section>
      )}

      {mode === "import" && (
        <section className="card space-y-4 p-5">
          <h2 className="text-section-title text-ink">Import a recovery file</h2>
          <p className="text-body text-ink-muted">Use this on a new computer, or after clearing this browser&apos;s data.</p>
          <input
            type="file"
            accept="application/json,.json"
            onChange={(e) => setImportFile(e.target.files?.[0] ?? null)}
            className="block text-body text-ink"
            aria-label="Recovery file"
          />
          <label className="block max-w-sm text-body text-ink">
            Passphrase
            <Input type="password" autoComplete="current-password" value={passphrase} onChange={(e) => setPassphrase(e.target.value)} className="mt-1 w-full" />
          </label>
          <div className="flex gap-2">
            <Button onClick={importKeys} disabled={!importFile || !passphrase || busy}>
              {busy ? "Unlocking..." : "Import"}
            </Button>
            <Button variant="ghost" onClick={() => setMode("idle")}>
              Cancel
            </Button>
          </div>
        </section>
      )}

      <p className="text-caption text-ink-muted">
        The key lives in this browser&apos;s storage. Clearing site data removes it - keep the recovery file. Each computer that opens records needs the
        key: import the recovery file there.
      </p>
    </div>
  );
}

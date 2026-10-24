"use client";

import {useState} from "react";
import {Banner} from "@/components/ui/Banner";
import {Button, Input} from "@/components/ui/controls";
import {KeyValuePanel} from "@/components/ui/KeyValuePanel";
import {useSnackbar} from "@/components/ui/Snackbar";
import type {RecordArtifactDoc, RecordDeliveryState} from "@/lib/models/RecordArtifact";

const STATE_LABEL: Record<RecordDeliveryState, string> = {
  pending: "Queued - sending shortly",
  sending: "Sending...",
  sent: "Emailed",
  logged: "Not emailed - email isn't set up on this deployment",
  failed: "The email failed to send",
  no_email: "Not sent - the owner has no email address on file",
  link_only: "Link created by staff (not emailed)",
};

/**
 * The record's owner delivery (clinic mode): the claim link + certificate emailed when the record
 * confirmed, its state, and "Send again" / "Get link" - each issues a NEW link and the old one stops
 * working. A fresh link is shown once so it can be copied; the server never stores it readably.
 */
export function RecordDeliveryPanel({record, onChanged}: {record: RecordArtifactDoc; onChanged: () => void}) {
  const snackbar = useSnackbar();
  const [busy, setBusy] = useState<"email" | "link" | null>(null);
  const [fresh, setFresh] = useState<{url: string; email?: string} | null>(null);
  const delivery = record.delivery;
  const fmt = (d: Date | string | number) => new Date(d).toLocaleString(undefined, {dateStyle: "medium", timeStyle: "short"});

  async function deliver(mode: "email" | "link") {
    setBusy(mode);
    try {
      const res = await fetch(`/api/records/${record.recordId}/delivery`, {
        method: "POST",
        headers: {"Content-Type": "application/json"},
        body: JSON.stringify({mode}),
      });
      const body = await res.json().catch(() => null);
      if (!res.ok) {
        snackbar.show(body?.error?.message ?? "Could not create a link", "danger");
        return;
      }
      setFresh({url: body.url, email: body.email});
      if (mode === "link") snackbar.show("New link created - copy it below", "ok");
      else snackbar.show(body.email === "sent" ? `Emailed to ${body.sentTo}` : "Link created - copy it below", body.email === "failed" ? "danger" : "ok");
      onChanged();
    } finally {
      setBusy(null);
    }
  }

  const emailed = delivery && ["sent", "logged", "failed", "sending"].includes(delivery.state);

  return (
    <div className="max-w-2xl space-y-4">
      <div>
        <h3 className="text-emphasized font-semibold text-ink">Owner delivery</h3>
        <p className="text-caption text-ink-muted">
          The owner gets a link (and QR) that adds this record to the DogTag app, with the certificate PDF attached.
        </p>
      </div>

      {delivery ? (
        <KeyValuePanel
          rows={[
            {key: "state", label: "Status", value: STATE_LABEL[delivery.state]},
            ...(delivery.sentTo ? [{key: "to", label: "Sent to", value: delivery.sentTo}] : []),
            ...(delivery.sentAt ? [{key: "at", label: "Emailed", value: fmt(delivery.sentAt)}] : []),
            ...(delivery.exp ? [{key: "exp", label: "Link expires", value: fmt(delivery.exp * 1000)}] : []),
            {
              key: "used",
              label: "Opened in the app",
              value: delivery.redeemCount > 0 && delivery.firstRedeemedAt ? `${delivery.redeemCount} time(s), first ${fmt(delivery.firstRedeemedAt)}` : "Not yet",
            },
          ]}
        />
      ) : (
        <p className="text-body text-ink-muted">Not sent to the owner yet.</p>
      )}

      {fresh && (
        <div className="space-y-2">
          {fresh.email && fresh.email !== "sent" && (
            <Banner tone="warn" title={fresh.email === "logged" ? "Email isn't set up yet" : "The email failed to send"}>
              Copy this link and send it to the owner yourself.
            </Banner>
          )}
          <div className="flex gap-2">
            <Input readOnly value={fresh.url} aria-label="Claim link" onFocus={(e) => e.currentTarget.select()} />
            <Button variant="secondary" onClick={() => navigator.clipboard.writeText(fresh.url).then(() => snackbar.show("Link copied", "ok"))}>
              Copy
            </Button>
          </div>
        </div>
      )}

      <div className="flex flex-wrap gap-2">
        <Button variant="secondary" size="sm" onClick={() => deliver("email")} disabled={busy !== null}>
          {busy === "email" ? "Sending..." : emailed ? "Send again" : "Email to owner"}
        </Button>
        <Button variant="ghost" size="sm" onClick={() => deliver("link")} disabled={busy !== null}>
          {busy === "link" ? "Creating..." : "Get link"}
        </Button>
        <a
          href={`/api/records/${record.recordId}/certificate`}
          target="_blank"
          rel="noopener"
          className="inline-flex min-h-9 items-center rounded-control px-3 text-body font-medium text-link hover:underline"
        >
          Certificate PDF
        </a>
      </div>
      {delivery?.exp && (
        <p className="text-caption text-ink-faint">Send again or Get link replaces the current link - the old one stops working.</p>
      )}
    </div>
  );
}

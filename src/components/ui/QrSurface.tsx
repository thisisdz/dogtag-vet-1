"use client";

import {useEffect, useState} from "react";
import QRCode from "qrcode";
import {formatCountdown} from "@/lib/format";

export interface QrSurfaceProps {
  data: string;
  caption?: string;
  /** Unix seconds this code stops being valid - renders a live countdown beneath the code. */
  expiresAt?: number;
  size?: number;
}

/** QR surfaces always print on a white quiet zone and carry an expiry countdown for one-time
 * tokens - design-system.md. The quiet zone uses the fixed `--qr-paper` token. The QR encoder
 * cannot read CSS, so its module color is the Ink token's hex (docs/BRAND.md). */
export function QrSurface({data, caption, expiresAt, size = 220}: QrSurfaceProps) {
  const [dataUrl, setDataUrl] = useState<string | null>(null);
  // Unknown (null) until mounted: reading the clock during render made the server's "Expires in
  // 10:00" and the client's hydrating "9:59" disagree - a hydration error that discards the tree.
  // The countdown line keeps its height with a placeholder until the first client tick.
  const [now, setNow] = useState<number | null>(null);

  useEffect(() => {
    let cancelled = false;
    QRCode.toDataURL(data, {margin: 2, width: size, color: {dark: "#1E1A19", light: "#FFFFFF"}})
      .then((url) => {
        if (!cancelled) setDataUrl(url);
      })
      .catch(() => {
        if (!cancelled) setDataUrl(null);
      });
    return () => {
      cancelled = true;
    };
  }, [data, size]);

  useEffect(() => {
    if (expiresAt === undefined) return;
    const tick = () => setNow(Math.floor(Date.now() / 1000));
    tick();
    const interval = setInterval(tick, 1000);
    return () => clearInterval(interval);
  }, [expiresAt]);

  const remaining = expiresAt !== undefined && now !== null ? expiresAt - now : undefined;
  const expired = remaining !== undefined && remaining <= 0;

  return (
    <div className="inline-flex flex-col items-center gap-2">
      <div
        className="rounded-card p-4"
        style={{backgroundColor: "var(--qr-paper)", width: size + 32, height: size + 32}}
      >
        {dataUrl ? (
          // eslint-disable-next-line @next/next/no-img-element -- a data: URL, not an optimizable remote image
          <img src={dataUrl} alt="QR code" width={size} height={size} />
        ) : (
          <div style={{width: size, height: size}} className="animate-pulse bg-surface-2" />
        )}
      </div>
      {caption && <p className="text-caption text-ink-muted">{caption}</p>}
      {expiresAt !== undefined && (
        <p className={`text-caption ${expired ? "text-danger" : "text-ink-faint"}`}>
          {remaining === undefined ? " " : expired ? "Expired" : `Expires in ${formatCountdown(remaining)}`}
        </p>
      )}
    </div>
  );
}

import {afterEach, describe, expect, it, vi} from "vitest";
import {createElement} from "react";
import {renderToString} from "react-dom/server";
import {QrSurface} from "@/components/ui/QrSurface";

/**
 * `QrSurface`'s pre-mount output must not depend on the clock: the server renders it at one
 * instant and the client hydrates it a moment later, and a countdown read during render ("Expires
 * in 10:00" vs "9:59") was a hydration error that made React discard and regenerate the tree.
 * `renderToString` runs no effects, so its output is exactly what both of those passes produce.
 */

const EXPIRES_AT = 1_767_269_400; // 2026-01-01T12:10:00Z

function render(atUnixSeconds: number): string {
  vi.setSystemTime(atUnixSeconds * 1000);
  return renderToString(createElement(QrSurface, {data: "https://vet.example/p/abc", caption: "Scan", expiresAt: EXPIRES_AT}));
}

describe("QrSurface hydration", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("renders the same pre-mount markup regardless of the clock", () => {
    vi.useFakeTimers();
    const serverHtml = render(EXPIRES_AT - 600);
    const clientHtml = render(EXPIRES_AT - 599);
    expect(clientHtml).toBe(serverHtml);
    // The countdown line is reserved (layout stays stable) but only filled in after mount.
    expect(serverHtml).not.toContain("Expires in");
    expect(serverHtml).not.toContain("Expired");
    expect(serverHtml).toContain("text-ink-faint");
  });

  it("renders no countdown line at all without an expiry", () => {
    const html = renderToString(createElement(QrSurface, {data: "https://vet.example/p/abc"}));
    expect(html).not.toContain("text-ink-faint");
  });
});

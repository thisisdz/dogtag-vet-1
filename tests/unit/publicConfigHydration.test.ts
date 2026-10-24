import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";

/**
 * Explorer links on `AddressChip`/`HashCell` (via `MonoValue`) must render the SAME href on the
 * server pass (Node, no `window`, so the module-scope `publicEnv` is the build-time fallback) and
 * the client's hydrating pass (`window.__DOGTAG_VET_PUBLIC_CONFIG__` injected) - React never
 * patches up an attribute mismatch, so a divergence left the link on the placeholder domain. Both
 * passes read `PublicConfigProvider`'s server-seeded context instead. Each "side" gets a fresh
 * module graph (`vi.resetModules()`), since `publicEnv` is computed once at import time.
 */

const FALLBACK_EXPLORER = "https://roax-testnet.blockscout.example";
const RUNTIME_CONFIG = {
  roaxRpcUrl: "https://rpc.roax.net",
  roaxChainId: 135,
  roaxExplorerUrl: "https://explorer.roax.net",
  vetIssuerFactoryAddress: "",
  entityRegistryAddress: "",
  dogTagSbtAddress: "",
  verificationRegistryAddress: "",
  delegationRegistryAddress: "",
  operatorLowPlasma: 0.1,
  adminPortalUrl: "",
};
const ADDRESS = "0x1bd279d3c9fc85eb3e4d304ee890435b6a5ca4cc";
const TX = `0x${"ab".repeat(32)}`;

async function renderChips(withProvider: boolean): Promise<string> {
  const {createElement} = await import("react");
  const {renderToString} = await import("react-dom/server");
  const {PublicConfigProvider} = await import("@/components/PublicConfigProvider");
  const {AddressChip} = await import("@/components/ui/AddressChip");
  const {HashCell} = await import("@/components/ui/HashCell");
  const chips = createElement(
    "div",
    null,
    createElement(AddressChip, {address: ADDRESS, chain: "roax"}),
    createElement(HashCell, {value: TX, chain: "roax", kind: "tx"}),
  );
  return renderToString(withProvider ? createElement(PublicConfigProvider, {config: RUNTIME_CONFIG, children: chips}) : chips);
}

function setWindow(value: unknown) {
  (globalThis as {window?: unknown}).window = value;
}

describe("explorer links render identically on server and client", () => {
  beforeEach(() => {
    vi.resetModules();
    delete process.env.NEXT_PUBLIC_ROAX_EXPLORER_URL;
    delete (globalThis as {window?: unknown}).window;
  });

  afterEach(() => {
    delete (globalThis as {window?: unknown}).window;
  });

  it("the server render uses the runtime explorer URL, not the build-time fallback", async () => {
    const html = await renderChips(true);
    expect(html).toContain(`href="https://explorer.roax.net/address/${ADDRESS}"`);
    expect(html).toContain(`href="https://explorer.roax.net/tx/${TX}"`);
    expect(html).not.toContain(FALLBACK_EXPLORER);
  });

  it("the client's hydrating render matches the server render byte for byte", async () => {
    const serverHtml = await renderChips(true);

    vi.resetModules();
    setWindow({__DOGTAG_VET_PUBLIC_CONFIG__: RUNTIME_CONFIG});
    const clientHtml = await renderChips(true);

    expect(clientHtml).toBe(serverHtml);
  });

  it("without the provider, the server and client disagree - the bug the provider exists to fix", async () => {
    const serverHtml = await renderChips(false);
    expect(serverHtml).toContain(FALLBACK_EXPLORER);

    vi.resetModules();
    setWindow({__DOGTAG_VET_PUBLIC_CONFIG__: RUNTIME_CONFIG});
    const clientHtml = await renderChips(false);

    expect(clientHtml).toContain("https://explorer.roax.net");
    expect(clientHtml).not.toBe(serverHtml);
  });
});

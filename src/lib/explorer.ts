import {type PaymentChainKey} from "@/lib/chains";
import {publicEnv, type PublicEnv} from "@/lib/env.public";

/** Was `"roax" | PaymentChainKey` before WP4.18: `"roax"` was the identity chain, distinct from
 * (and excluded from) the payment-chain union. Now that ROAX is the only payment chain too
 * (`PaymentChainKey` = `"roax"`), the two collapsed to the same type - kept as its own alias
 * rather than inlined so call sites (`AddressChip`, `HashCell`) don't need to change if a second
 * chain is ever added back. */
export type ExplorerChainKey = PaymentChainKey;

export type ExplorerKind = "address" | "tx" | "token";

/** Each chain's explorer base, read from a given `PublicEnv` rather than off the module-scope
 * `paymentChainByKey[chain].blockExplorers` (built from `publicEnv` once, at import time) so a
 * render can pass `usePublicConfig()`'s value and get the same link on the server and the client.
 * A `Record`, so adding a chain to `PaymentChainKey` fails to compile until its explorer is wired
 * here too. */
const explorerBaseByKey: Record<ExplorerChainKey, (env: PublicEnv) => string> = {
  roax: (env) => env.roaxExplorerUrl,
};

/** Single source of truth for block-explorer links. Every AddressChip and HashCell in the app
 * routes through this instead of hand-building a URL, so a chain's explorer base only ever needs
 * to change in one place. `env` defaults to the module-scope `publicEnv`; rendered links pass
 * `usePublicConfig()` instead (see `MonoValue`). */
export function explorerUrl(chain: ExplorerChainKey, kind: ExplorerKind, value: string, env: PublicEnv = publicEnv): string {
  const base = explorerBaseByKey[chain](env);
  if (!base) return "";
  const segment = kind === "tx" ? "tx" : kind === "token" ? "token" : "address";
  return `${base.replace(/\/$/, "")}/${segment}/${value}`;
}

import "server-only";
import {getServerEnv} from "@/lib/env";
import type {InjectedPublicConfig} from "@/lib/env.public";

/**
 * The runtime public config this server process is ACTUALLY running with - one read, shared by
 * the two places that hand it to the browser so they can never disagree:
 * `PublicConfigInitScript` (writes it onto `window.__DOGTAG_VET_PUBLIC_CONFIG__` for module-scope
 * readers like `chains.ts`/`wagmi.ts`) and the root layout's `PublicConfigProvider` (seeds a React
 * context, so client components render the same values during SSR and after hydration - see
 * `src/components/PublicConfigProvider.tsx`). Read through `getServerEnv()`'s dynamic
 * `process.env` parse, never a bundle-inlined `NEXT_PUBLIC_*` literal, so one built image serves
 * every deployment's own config.
 */
export function runtimePublicConfig(): Required<InjectedPublicConfig> {
  const env = getServerEnv();
  return {
    roaxRpcUrl: env.ROAX_RPC_URL,
    roaxChainId: env.ROAX_CHAIN_ID,
    roaxExplorerUrl: env.ROAX_EXPLORER_URL,
    vetIssuerFactoryAddress: env.VET_ISSUER_FACTORY_ADDRESS ?? "",
    entityRegistryAddress: env.ENTITY_REGISTRY_ADDRESS ?? "",
    dogTagSbtAddress: env.DOGTAG_SBT_ADDRESS ?? "",
    verificationRegistryAddress: env.VERIFICATION_REGISTRY_ADDRESS ?? "",
    delegationRegistryAddress: env.DELEGATION_REGISTRY_ADDRESS ?? "",
    // WP4.19 - see env.public.ts's own doc comment on operatorLowPlasma/adminPortalUrl for why
    // these two are runtime, not build-time-inlined, values.
    operatorLowPlasma: env.OPERATOR_LOW_PLASMA,
    adminPortalUrl: env.ADMIN_PORTAL_URL ?? "",
  };
}

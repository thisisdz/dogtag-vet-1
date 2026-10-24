"use client";

import {createContext, useContext, useMemo, type ReactNode} from "react";
import {computePublicEnv, publicEnv, type InjectedPublicConfig, type PublicEnv} from "@/lib/env.public";

// Default: the module-scope `publicEnv` - only reached outside the root layout's provider (a unit
// test rendering a component on its own).
const PublicConfigContext = createContext<PublicEnv>(publicEnv);

/** Seeded by the root layout with `runtimePublicConfig()` - the same object
 * `PublicConfigInitScript` injects onto `window` - so client components render this deployment's
 * real runtime config during SSR (where the module-scope `publicEnv` only ever sees the build-time
 * fallback, since Node has no `window`) and after hydration alike. Same pattern as
 * `BrandProvider`. */
export function PublicConfigProvider({config, children}: {config: InjectedPublicConfig; children: ReactNode}) {
  const value = useMemo(() => computePublicEnv(config), [config]);
  return <PublicConfigContext.Provider value={value}>{children}</PublicConfigContext.Provider>;
}

/** The runtime public config, identical on the server render and the client's hydrating render -
 * use it for any rendered output (an `href`, a label) built from a runtime-injected field. */
export function usePublicConfig(): PublicEnv {
  return useContext(PublicConfigContext);
}

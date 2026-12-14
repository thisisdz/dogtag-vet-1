import "server-only";
import {notFound} from "next/navigation";
import {getServerEnv} from "@/lib/env";

/** The Vaccinations pages exist only on a groom deployment. */
export function requireGroomMode(): void {
  if (getServerEnv().DOGTAG_APP_MODE !== "groom") notFound();
}

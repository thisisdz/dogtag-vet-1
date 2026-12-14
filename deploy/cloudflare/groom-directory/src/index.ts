import directory from "../groomers.json";

/**
 * `GET /v1/groomers` - the groomers the DogTag app can book (docs/GROOM-APP-API.md). Each listed
 * groom deployment's public profile (`GET {baseUrl}/v1/groom/profile`) is fetched and returned with
 * its `baseUrl`, which the app then uses for that groomer's booking and vaccine endpoints. A groomer
 * whose deployment can't be reached is left out rather than failing the whole list. Cached at the
 * edge for 5 minutes.
 */
interface Entry {
  slug: string;
  baseUrl: string;
  listed: boolean;
}

const CACHE_SECONDS = 300;

async function profile(entry: Entry): Promise<Record<string, unknown> | null> {
  try {
    const res = await fetch(`${entry.baseUrl}/v1/groom/profile`, {
      headers: {accept: "application/json"},
      cf: {cacheTtl: CACHE_SECONDS, cacheEverything: true},
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) return null;
    const body = (await res.json()) as Record<string, unknown>;
    return {...body, slug: entry.slug, baseUrl: entry.baseUrl};
  } catch {
    return null;
  }
}

export default {
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (request.method !== "GET" || url.pathname !== "/v1/groomers") {
      return Response.json({error: {code: "not_found", message: "Not found."}}, {status: 404});
    }
    const entries = (directory.groomers as Entry[]).filter((g) => g.listed);
    const groomers = (await Promise.all(entries.map(profile))).filter((g): g is Record<string, unknown> => g !== null);
    return Response.json({groomers}, {headers: {"Cache-Control": `public, max-age=${CACHE_SECONDS}`}});
  },
} satisfies ExportedHandler;

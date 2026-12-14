#!/usr/bin/env node
// Adds a grooming business: writes its own Worker config from wrangler.groom.template.jsonc and
// lists it in the groomer directory (groom-directory/groomers.json). Run from deploy/cloudflare:
//
//   node scripts/new-groomer.mjs <slug> <domain>
//   node scripts/new-groomer.mjs happy-paws happy-paws.groom.dogtagapp.com
//
// It changes nothing on Cloudflare. Follow the printed steps (docs/GROOM-PORTAL.md, "Add a groomer").
import {existsSync, readFileSync, writeFileSync} from "node:fs";
import {dirname, join} from "node:path";
import {fileURLToPath} from "node:url";

const here = join(dirname(fileURLToPath(import.meta.url)), "..");
const [slug, domain] = process.argv.slice(2);
if (!slug || !/^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/.test(slug) || !domain || !/^[a-z0-9.-]+\.[a-z]{2,}$/.test(domain)) {
  console.error("Usage: node scripts/new-groomer.mjs <slug: a-z 0-9 -> <domain, e.g. happy-paws.groom.dogtagapp.com>");
  process.exit(1);
}

const file = `wrangler.groom-${slug}.jsonc`;
const worker = `dogtag-groom-${slug}`;
if (existsSync(join(here, file))) {
  console.error(`${file} already exists.`);
  process.exit(1);
}
const template = readFileSync(join(here, "wrangler.groom.template.jsonc"), "utf8");
writeFileSync(
  join(here, file),
  template.replaceAll("__DOMAIN__", domain).replaceAll("__SLUG__", slug).replaceAll("__FILE__", file).replaceAll("__WORKER__", worker),
);

const listPath = join(here, "groom-directory", "groomers.json");
const list = JSON.parse(readFileSync(listPath, "utf8"));
if (!list.groomers.some((g) => g.slug === slug)) {
  list.groomers.push({slug, baseUrl: `https://${domain}`, listed: false});
  writeFileSync(listPath, `${JSON.stringify(list, null, 2)}\n`);
}

console.log(`Wrote ${file} (Worker ${worker}) and added "${slug}" to groom-directory/groomers.json (listed: false).

Next steps - you run these:
  1. Create an Atlas database user for a NEW database "dogtag-groom-${slug}" (never share a database).
  2. npx wrangler secret put MONGODB_URI -c ${file}
     npx wrangler secret put AUTH_SECRET -c ${file}
     npx wrangler secret put EMAIL_SERVER -c ${file}
  3. npx wrangler deploy -c ${file}
  4. Sign in at https://${domain}, add the groomer as Owner, then they add services, hours and a records key.
  5. Set "listed": true for "${slug}" in groom-directory/groomers.json and deploy the directory:
     cd groom-directory; npx wrangler deploy`);

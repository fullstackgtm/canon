import type { ImportDoc } from "./imports.ts";

// Attribution (`@canon/attribution`) shipped as Campaigns (`@canon/campaigns`) from 0.6.0. A module's id is fixed, so
// Campaigns is a new install, and its import (campaignsImport.ts) copies a workspace's Attribution docs into it, each
// under its own key. Every collection keeps its shape, and the module's own writes are keyed the same way (a web event,
// a touch, a deal's contact, a credit), so a doc the new install already wrote is left as it is and nothing counts twice.
export const CAMPAIGNS_MODULE = "@canon/campaigns";
export const ATTRIBUTION_MODULE = "@canon/attribution";
export const CAMPAIGNS_IMPORT = "campaigns.attribution";
export const ATTRIBUTION_COLLECTIONS = [
  "channels", "statuses", "rules", "settings", "campaigns", "members", "spend", "webEvents", "touches", "dealPeople", "credits",
] as const;
const PAGE = 100;

/** One page of Attribution's docs in a collection, by key after `after` (scope.ts's moduleDocsPage). */
export type AttributionPage = (collection: string, after: string | null, n: number) => Promise<Array<{ key: string; data: Record<string, unknown>; createdAt: number }>>;

/** The import's next batch: up to 100 docs, collection by collection, and the cursor after them (null when done). */
export async function attributionBatch(page: AttributionPage, cursor: string | null): Promise<{ docs: ImportDoc[]; cursor: string | null }> {
  let { at, after }: { at: number; after: string | null } = cursor ? JSON.parse(cursor) : { at: 0, after: null };
  const docs: ImportDoc[] = [];
  while (at < ATTRIBUTION_COLLECTIONS.length && docs.length < PAGE) {
    const collection = ATTRIBUTION_COLLECTIONS[at], want = PAGE - docs.length;
    const rows = await page(collection, after, want);
    for (const d of rows) docs.push({ collection, key: d.key, createdAt: d.createdAt, data: d.data });
    if (rows.length < want) [at, after] = [at + 1, null];
    else after = rows[rows.length - 1].key;
  }
  return { docs, cursor: at < ATTRIBUTION_COLLECTIONS.length ? JSON.stringify({ at, after }) : null };
}

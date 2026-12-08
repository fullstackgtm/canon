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
/** At most this many source docs read in one batch, so a run of docs left behind can't outgrow a mutation's reads. */
const SCAN = 1000;

/** One page of Attribution's docs in a collection, by key after `after` (scope.ts's moduleDocsPage). */
export type AttributionPage = (collection: string, after: string | null, n: number) => Promise<Array<{ key: string; data: Record<string, unknown>; createdAt: number }>>;

/** Whether a deal a doc names is still live in the workspace (not deleted or archived). */
export type LiveDeal = (id: string) => Promise<boolean>;
/** The collections whose docs name a deal: a doc of a deal since deleted or archived stays behind, as Recount would drop it. */
const OF_DEAL = new Set<string>(["dealPeople", "credits"]);

/**
 * The import's next batch: up to 100 docs, collection by collection, and the cursor after them (null when done). Each
 * copies a doc Attribution already holds, so its company and person refs pass as held.
 */
export async function attributionBatch(page: AttributionPage, cursor: string | null, liveDeal: LiveDeal = async () => true): Promise<{ docs: ImportDoc[]; cursor: string | null }> {
  let { at, after }: { at: number; after: string | null } = cursor ? JSON.parse(cursor) : { at: 0, after: null };
  const docs: ImportDoc[] = [];
  let read = 0;
  while (at < ATTRIBUTION_COLLECTIONS.length && docs.length < PAGE && read < SCAN) {
    const collection = ATTRIBUTION_COLLECTIONS[at], want = PAGE - docs.length;
    const rows = await page(collection, after, want);
    read += rows.length;
    for (const d of rows) {
      if (OF_DEAL.has(collection) && !(await liveDeal(String(d.data.deal)))) continue;
      docs.push({ collection, key: d.key, createdAt: d.createdAt, held: true, data: d.data });
    }
    if (rows.length < want) [at, after] = [at + 1, null];
    else after = rows[rows.length - 1].key;
  }
  return { docs, cursor: at < ATTRIBUTION_COLLECTIONS.length ? JSON.stringify({ at, after }) : null };
}

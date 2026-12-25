/**
 * The treg key a workspace searches with: this install's TREG_TOKEN, or on a self-hosted install without one, the key
 * an admin saved in the app (convex/dataKey.ts). The saved key serves only the workspace that saved it. The hosted app
 * never reads a saved key. Kept apart from treg.ts so a query can ask without loading the provider clients.
 */
import { internal } from "../../_generated/api";
import type { ActionCtx, QueryCtx } from "../../_generated/server";
import { isSelfHost, type IntegrationEnv } from "../integrationsAvailable.ts";
import type { Sealed } from "../sealed.ts";
import { decryptFromStorage } from "../tokenHelpers.ts";
import { paidCallsAllowed } from "../treg.ts";

type KeyCtx = Pick<QueryCtx, "db"> | Pick<ActionCtx, "runQuery">;

/** The key this install sets itself. */
export const installTregKey = (): string | null => process.env.TREG_TOKEN?.trim() || null;

/** Whether `who` may save this workspace's own key: an admin, on a self-hosted install that sets none itself. */
export const maySaveKey = (who: { role: string }) => isSelfHost() && !installTregKey() && who.role === "admin";

/** The `integrations` row of the key `orgId` saved. Research before sign-up has no workspace, so no saved key. */
export async function savedTregRow(db: QueryCtx["db"], orgId: string) {
  const id = db.normalizeId("organizations", orgId);
  return id && await db.query("integrations").withIndex("by_orgId_provider", (q) => q.eq("orgId", id).eq("provider", "treg")).first();
}

/** The key `orgId` saved, still encrypted, and when. */
export async function savedTregKey(ctx: KeyCtx, orgId: string): Promise<{ key: Sealed; savedAt: number } | null> {
  if (!isSelfHost()) return null;
  if (!("db" in ctx)) return ctx.runQuery(internal.dataKey.sealed, { orgId });
  const row = await savedTregRow(ctx.db, orgId);
  return row?.isActive ? { key: row.accessToken, savedAt: row.connectedAt ?? row.createdAt } : null;
}

/**
 * The `providerPacing` row that says whether `orgId` may call `provider` now. This install's key has one for every
 * workspace. A saved key has its own, so treg stopping it stops no other workspace, and saving a new key starts clean.
 */
export async function pacedAs(ctx: KeyCtx, orgId: string, provider: string): Promise<string> {
  const saved = installTregKey() ? null : await savedTregKey(ctx, orgId);
  return saved ? `${provider}@${orgId}@${saved.savedAt}` : provider;
}

/** Whether `orgId` has a treg key, for queries and mutations as well as actions. */
export async function tregSet(ctx: KeyCtx, orgId: string): Promise<boolean> {
  return Boolean(installTregKey() ?? await savedTregKey(ctx, orgId));
}

/** The treg key `orgId` calls with, in the clear: for actions, at the moment they call. */
export async function tregToken(ctx: KeyCtx, orgId: string): Promise<string | null> {
  const install = installTregKey();
  if (install) return install;
  const saved = await savedTregKey(ctx, orgId);
  return saved && await decryptFromStorage(saved.key);
}

/** What the registry resolves `orgId`'s providers on. A saved key counts as this install's, and only its presence is passed. */
export async function providerEnv(ctx: KeyCtx, orgId: string): Promise<IntegrationEnv> {
  return {
    TREG_TOKEN: await tregSet(ctx, orgId) ? "set" : undefined,
    TREG_PAID_CALLS: paidCallsAllowed() ? "on" : "off",
    UNIPILE_API_KEY: process.env.UNIPILE_API_KEY,
    UNIPILE_DSN: process.env.UNIPILE_DSN,
  };
}

/** What a person reads when a search needs a key and there is none. It never names a server setting: they may not run the server. */
export const searchOff = () => isSelfHost()
  ? "Search is off: Canon has no key for its data source yet. An admin can add one in Settings → Data providers."
  : "Search for companies and people is off here.";

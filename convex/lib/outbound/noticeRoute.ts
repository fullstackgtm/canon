/**
 * How Canon emails a member their own notices (docs/modules.md, "Outbound"): from its transactional sender where one is
 * set up, else, on a self-hosted install, through the mailbox they linked themselves (an app password, or a sign-in with Google or Microsoft), to that
 * mailbox's own address. Never through a teammate's.
 */
import type { Doc, Id } from "../../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../../_generated/server";
import { isOwnMailbox } from "../email/ownMailbox";
import { integrationEnabled } from "../integrationsAvailable";
import { providerReady } from "./adapters";

export type NoticeRoute =
  | { by: "canon" }
  | { by: "mailbox"; account: Doc<"emailAccounts"> }
  /** `stopped`: they linked one, and it needs a person. `may`: whether they can link one here. */
  | { by: null; stopped: Doc<"emailAccounts"> | null; may: boolean };

const ACCOUNTS_READ = 50;

export async function noticeRoute(ctx: QueryCtx | MutationCtx, orgId: Id<"organizations">, userId: Id<"users">): Promise<NoticeRoute> {
  if (providerReady("email")) return { by: "canon" };
  if (!integrationEnabled("ownMailbox")) return { by: null, stopped: null, may: false };
  const own = (await ctx.db.query("emailAccounts").withIndex("by_userId", (q) => q.eq("userId", userId)).take(ACCOUNTS_READ))
    .filter((a) => a.orgId === orgId && a.status !== "disconnected" && isOwnMailbox(a.unipileAccountId));
  // The address they sign in with first, then the one linked longest, so it stays the same one from day to day.
  const email = (await ctx.db.get(userId))?.email?.toLowerCase();
  own.sort((a, b) => Number(b.address === email) - Number(a.address === email) || a.connectedAt - b.connectedAt);
  // A paused one is tried: its server may answer again by now, and a send that can't reach it is tried again.
  const account = own.find((a) => a.status !== "credentials");
  if (account) return { by: "mailbox", account };
  return { by: null, stopped: own[0] ?? null, may: own.length > 0 || !integrationEnabled("unipile") };
}

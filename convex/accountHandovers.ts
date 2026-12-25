/**
 * Accounts handed to a member: the one bell notice each hand-over leaves them, and Home's "Your accounts to start".
 *
 * A hand-over is written in batches (records.bulkRegister, 25 at a time), so each batch joins the recipient's unread
 * notice from the same person rather than adding one. The notice names no account, only how many: it outlives the
 * recipient's sight of them. An account that moves on, an Undo included, leaves the notice, and an empty one is deleted.
 */
import { v } from "convex/values";
import { action, internalMutation, internalQuery, type MutationCtx } from "./_generated/server";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { settleAfterCommit } from "./associations";
import { agentClientOf } from "./lib";
import { hiddenFields, may, type Access } from "./lib/access";
import { phoneHref, splitExtension } from "./lib/dialer/telnyx";
import { nextMeetings } from "./lib/meetings";
import { noticeRecipient, writeNotice } from "./lib/notifications";
import type { ContactRow } from "./lib/recordContract";
import { partyOwnerOf, partyRegisterId } from "./objects";
import { principalAccess } from "./permissions";
import { callerClient, requireCaller } from "./records";

export const HANDOVER_SOURCE = "core:account-handover";
/** Unread notices read to find the one a batch joins. */
const UNREAD_READ = 200;
/** Accounts one notice counts; a larger hand-over says "or more". */
const COUNTED_MAX = 1000;
/** Accounts Home lists, and people read at each. */
const LISTED = 5;
const PEOPLE_READ = 200;

/** A member who may not read accounts, or whose accounts they are, is not told of them. */
const seesOwnAccounts = (access: Access) => may(access, "account", "read") && !hiddenFields(access, "account").includes("ownerId");

function words(ids: readonly string[], by: string) {
  const one = ids.length === 1;
  return {
    subject: `${ids.length >= COUNTED_MAX ? `${COUNTED_MAX} or more` : ids.length} ${one ? "account is" : "accounts are"} yours now`,
    message: `From ${by}. Open ${one ? "it" : "them"} to call or email someone there.`,
  };
}

/** Each account's register id, the one id a notice keeps, and who owns it now, to tell a move from a save that changed nothing. */
export const owners = internalQuery({
  args: { orgId: v.id("organizations"), ids: v.array(v.string()) },
  handler: async (ctx, { orgId, ids }) => Promise.all(ids.map(async (named): Promise<{ id: string; was: string | null } | null> => {
    const id = await partyRegisterId(ctx, orgId, "account", named);
    return id ? { id, was: await partyOwnerOf(ctx, orgId, "account", id) } : null;
  })),
});

async function unreadHandovers(ctx: MutationCtx, orgId: Id<"organizations">, userId: Id<"users">) {
  const rows = await ctx.db.query("notifications")
    .withIndex("by_orgId_userId_readAt", (q) => q.eq("orgId", orgId).eq("userId", userId).eq("readAt", undefined)).order("desc").take(UNREAD_READ);
  return rows.flatMap((n) => (n.handover ? [{ id: n._id, ...n.handover }] : []));
}

async function setAccounts(ctx: MutationCtx, notice: { id: Id<"notifications">; by: Id<"users"> }, accountIds: string[]) {
  if (!accountIds.length) return ctx.db.delete(notice.id);
  const by = (await ctx.db.get(notice.by))?.name ?? "A teammate";
  await ctx.db.patch(notice.id, { handover: { by: notice.by, accountIds }, ...words(accountIds, by) });
}

/** Accounts just given to `ownerId` (null: to no one) by a member. `tell` is false for an Undo, which puts back what was. */
export const moved = internalMutation({
  args: {
    orgId: v.id("organizations"), byId: v.id("users"), ownerId: v.union(v.string(), v.null()), tell: v.boolean(),
    accounts: v.array(v.object({ id: v.string(), was: v.union(v.string(), v.null()) })),
  },
  handler: async (ctx, { orgId, byId, ownerId, tell, accounts }) => {
    const changed = accounts.filter((a) => a.was !== ownerId);
    const gone = new Set(changed.map((a) => a.id));
    for (const was of new Set(changed.flatMap((a) => a.was ?? []))) {
      const userId = ctx.db.normalizeId("users", was);
      if (!userId) continue;
      for (const notice of await unreadHandovers(ctx, orgId, userId)) {
        const left = notice.accountIds.filter((id) => !gone.has(id));
        if (left.length < notice.accountIds.length) await setAccounts(ctx, notice, left);
      }
    }

    const toId = tell && ownerId !== byId && ownerId ? ctx.db.normalizeId("users", ownerId) : null;
    if (!toId || !changed.length || !(await noticeRecipient(ctx, orgId, toId))) return;
    const access = (await principalAccess(ctx, orgId, [toId]))?.[0];
    if (!access || !seesOwnAccounts(access)) return;
    const held = (await unreadHandovers(ctx, orgId, toId)).find((n) => n.by === byId);
    const accountIds = [...new Set([...(held?.accountIds ?? []), ...gone])].slice(0, COUNTED_MAX);
    if (held) return void await setAccounts(ctx, held, accountIds);
    await writeNotice(ctx, orgId, toId, {
      source: { kind: "module", moduleId: HANDOVER_SOURCE }, badge: "Accounts", link: "/dashboard/accounts?owner=me",
      handover: { by: byId, accountIds }, ...words(accountIds, (await ctx.db.get(byId))?.name ?? "A teammate"),
    });
  },
});

export type StartAccount = {
  id: string; name: string; domain: string;
  /** Who to start with there: someone with a number that may be called, else someone who may be emailed, else anyone. */
  person: { id: string; name: string; title: string | null; phone: string | null; canEmail: boolean } | null;
  /** When the next meeting planned with that person starts. */
  meetingAt: number | null;
};
export type AccountsToStart = { rows: StartAccount[]; total: number };

/** The caller's own accounts still marked New, best fit first, each with who to call or email. Null when their role can't tell which are theirs. */
export const toStart = action({
  /** `settle`: read past a save just made, such as the hand-over the caller was told of. */
  args: { settle: v.optional(v.boolean()) },
  handler: async (ctx, { settle }): Promise<AccountsToStart | null> => {
    const caller = await requireCaller(ctx, { read: true });
    const hidden = new Set(hiddenFields(caller.access, "account"));
    if (!seesOwnAccounts(caller.access) || hidden.has("status")) return null;
    const client = callerClient(ctx, caller);
    if (settle) await settleAfterCommit(ctx, client, caller.orgId);
    const { rows, total } = await client.list(caller.orgId, {
      filter: { ownerId: caller.access.userId, status: "new" }, sort: hidden.has("fit") ? { field: "updatedAt", dir: "desc" } : { field: "fit", dir: "desc" }, limit: LISTED,
    });
    const people = await Promise.all(rows.map(async (row): Promise<ContactRow[]> =>
      may(caller.access, "contact", "read") ? (await client.listContacts(caller.orgId, { filter: { accountIds: [row.id] }, limit: PEOPLE_READ })).rows : []));
    // The same check as Home's call list: a number or address on the do-not-contact list is not offered.
    const purpose = await agentClientOf(ctx) ? "automated_outreach" as const : "manual_action" as const;
    const check = (identifiers: Array<{ phone?: string; email?: string }>) =>
      ctx.runQuery(internal.suppressions.checkIdentifiers, { orgId: caller.orgId as Id<"organizations">, purpose, identifiers });
    const listed = await Promise.all(rows.map(async (row, i) => {
      const base = { id: row.id, name: row.name || row.domain, domain: row.domain };
      const first = <K extends "phone" | "email">(k: K, ok: (value: string) => boolean) => people[i]!.filter((p) => p[k] && ok(p[k])).slice(0, 50);
      const phones = first("phone", (n) => phoneHref(n) !== null);
      const emails = first("email", () => true);
      const [byPhone, byEmail] = await Promise.all([
        phones.length ? check(phones.map((p) => ({ phone: splitExtension(p.phone!).main }))) : [],
        emails.length ? check(emails.map((p) => ({ email: p.email! }))) : [],
      ]);
      const callable = new Set(phones.filter((_, j) => !byPhone[j]!.voice.blocked).map((p) => p.id));
      const mailable = new Set(emails.filter((_, j) => !byEmail[j]!.email.blocked).map((p) => p.id));
      const person = people[i]!.find((p) => callable.has(p.id)) ?? people[i]!.find((p) => mailable.has(p.id)) ?? people[i]![0];
      return { ...base, person: person ? {
        id: person.id, name: person.fullName, title: person.title ?? null, phone: callable.has(person.id) ? person.phone! : null, canEmail: mailable.has(person.id),
      } : null };
    }));
    const { next } = await nextMeetings(client, caller.access, caller.orgId, listed.flatMap((row) => (row.person ? [row.person.id] : [])), Date.now());
    return { total, rows: listed.map((row) => ({ ...row, meetingAt: (row.person && next.get(row.person.id)) ?? null })) };
  },
});

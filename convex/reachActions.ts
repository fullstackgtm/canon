"use node";
/** Looking for ways to reach one person on the plan of whoever pressed (lib/research/reachPerson.ts), and keeping what a page or a result shows. */
import { ConvexError, v } from "convex/values";
import { internalAction, type ActionCtx } from "./_generated/server";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { withDeadline } from "./lib/deadline";
import { splitExtension } from "./lib/dialer/telnyx";
import { withRetry } from "./lib/providers/treg";
import { lookForWays, type FoundWay, type Looked, type WayKind } from "./lib/research/reachPerson";
import type { SuppressionIdentifiers } from "./lib/suppressions/domain";
import { countryCalled, inFullAnywhere } from "./lib/textNumbers";
import { closed, readPerson, wantedOf, type Person } from "./reach";
import { editRecord, type ActionCaller } from "./records";
import { planDeps, planProblem, Stopped } from "./webProspectActions";

/** One person: five pages of their company's, and at most three searches with three pages each. */
const PERSON_MS = 3 * 60_000;

export const run = internalAction({
  args: { lookIds: v.array(v.id("contactLooks")) },
  handler: async (ctx, { lookIds: [lookId, ...rest] }): Promise<null> => {
    if (!lookId) return null;
    const row = await ctx.runMutation(internal.reach.claim, { lookId });
    // Erased, or run already: only those after it are left to do.
    if (!row) {
      if (rest.length) await ctx.scheduler.runAfter(0, internal.reachActions.run, { lookIds: rest });
      return null;
    }
    const web = { searches: 0, pages: 0, unread: 0 }, into: Looked = { found: [], pattern: null, site: false };
    let error: string | undefined, accountId: string | undefined, found: Array<FoundWay & { unsaved?: string }> = [];
    const { orgId, byUserId: userId, contactId } = row;
    try {
      // As the member who pressed is now, and only for what they could fill in then.
      const caller: ActionCaller | null = await ctx.runQuery(internal.dealPlays.principalCaller, { orgId, userId });
      if (!caller) throw new ConvexError("no_access");
      const person = await readPerson(ctx, caller, contactId);
      const { wanted, company } = await wantedOf(ctx, person);
      accountId = company?.id;
      const kinds = new Set<WayKind>(wanted.filter((kind) => row.wanted.includes(kind)));
      if (company && kinds.size) {
        try {
          await withDeadline(PERSON_MS, (signal) => lookForWays({ fullName: person.contact.fullName, title: person.contact.title ?? "" }, company, kinds,
            planDeps(ctx, userId, () => ctx.runQuery(internal.reach.goesOn, { lookId }), signal, web), into));
        } catch (cause) {
          error = cause instanceof Stopped ? "stopped" : planProblem(cause);
          console.warn(`ways to reach a person: ${error}: ${cause instanceof Error ? cause.message.slice(0, 200) : "unknown"}`);
        }
        // What the pages say is about who they were when it began, and goes on what they are now.
        const callerNow: ActionCaller | null = await ctx.runQuery(internal.dealPlays.principalCaller, { orgId, userId });
        if (!callerNow) throw new ConvexError("no_access");
        const personNow = await readPerson(ctx, callerNow, contactId), now = await wantedOf(ctx, personNow);
        if (personNow.contact.fullName !== person.contact.fullName || now.company?.id !== company.id || now.company.name !== company.name || now.company.domain !== company.domain) { error = "changed"; into.pattern = null; }
        else found = await keep(ctx, lookId, personNow, now.company, into.found.filter((way) => now.wanted.includes(way.kind)));
      }
    } catch (cause) {
      // Their role or the record changed since the press.
      error = cause instanceof ConvexError ? "no_access" : "web_search";
      console.warn(`ways to reach a person: ${cause instanceof Error ? cause.message.slice(0, 200) : "unknown"}`);
    }
    await withRetry(() => ctx.runMutation(internal.reach.finish, {
      lookId, rest, searches: web.searches, pages: web.pages, found, ...(accountId ? { accountId } : {}), ...(into.pattern ? { pattern: into.pattern } : {}), ...(error ? { error } : {}),
    }));
    return null;
  },
});

/** Put each thing found where it belongs, as the presser's own edit with its page; one nobody here may use is dropped, and one that can't be saved is shown with why. */
async function keep(ctx: ActionCtx, lookId: Id<"contactLooks">, person: Person, company: { id: string; name: string; country: string | null }, ways: readonly FoundWay[]): Promise<Array<FoundWay & { unsaved?: string }>> {
  const { caller, contact } = person;
  const orgId = caller.orgId as Id<"organizations">;
  // On the ledger, not the list: an address that failed or is not to be written to is no way to reach them.
  // A number is looked for as the page writes it and in full, as a do-not-call list has it.
  const keys = ways.map(({ kind, value }): SuppressionIdentifiers[] => {
    if (kind === "email") return [{ contactId: contact.id, email: value }];
    if (kind === "linkedin") return [{ contactId: contact.id, linkedinUrl: value }];
    const { main } = splitExtension(value), full = inFullAnywhere(main, countryCalled(company.country));
    return [{ contactId: contact.id, phone: main }, ...(full ? [{ phone: full }] : [])];
  });
  const listed = await Promise.all(keys.map((identifiers) => ctx.runQuery(internal.suppressions.checkIdentifiers, { orgId, purpose: "manual_action", identifiers })));
  const out: Array<FoundWay & { unsaved?: string }> = [];
  for (const [i, way] of ways.entries()) {
    const { kind, value, url } = way;
    if (listed[i]!.some((rules) => closed(kind, rules) || (kind === "email" && rules.email.blocked))) continue;
    const [object, id, patch, expect] = kind === "email" ? ["contact" as const, contact.id, { email: value, emailStatus: "found" }, { email: contact.email || null, fullName: contact.fullName }] as const
      : kind === "linkedin" ? ["contact" as const, contact.id, { linkedinUrl: value }, { linkedinUrl: contact.linkedinUrl || null, fullName: contact.fullName }] as const
        : kind === "phone" ? ["contact" as const, contact.id, { phone: value }, { phone: contact.phone || null, fullName: contact.fullName }] as const
          : ["account" as const, company.id, { phone: value }, { phone: null, name: company.name }] as const;
    try {
      await editRecord(ctx, caller, { object, id, patch, expect, idempotencyKey: `reach:${lookId}:${kind}`, evidence: `Found on ${url}` }, "edit", { settle: true });
      out.push(way);
    } catch (cause) {
      const said = cause instanceof ConvexError ? typeof cause.data === "string" ? cause.data : (cause.data as { message?: string } | null)?.message : null;
      out.push({ ...way, unsaved: (said ?? "They changed while Canon was looking.").slice(0, 200) });
    }
  }
  return out;
}

import type { PaginationResult } from "convex/server";
import { ConvexError, v } from "convex/values";
import { action } from "./_generated/server";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { callerClient, requireCaller, requireRowAccess } from "./records";
import { monthNow, publicIdentifier, warmPaths, type WarmPath } from "./lib/linkedin/warmPaths";
import { paidCallsAllowed } from "./lib/treg";
import { fetchNetworkHistory } from "./lib/providers/networkHistory";
import { MICRO, creditsForCost } from "./lib/creditPacks";

export const forContact = action({
  args: { contactId: v.string() },
  handler: async (ctx, { contactId }): Promise<{ identifier: string | null; stored: boolean; paths: WarmPath[] }> => {
    const caller = await requireCaller(ctx, { read: true });
    const contact = await callerClient(ctx, caller).getContact(caller.orgId, contactId);
    if (!contact) throw new ConvexError("Contact unavailable");
    const identifier = publicIdentifier(contact.linkedinUrl ?? "");
    if (!identifier) return { identifier: null, stored: false, paths: [] };
    const orgId = caller.orgId as Id<"organizations">;
    const prospect = await ctx.runQuery(internal.linkedinNetwork.profile, { orgId, publicIdentifier: identifier });
    if (!prospect?.jobs.length) return { identifier, stored: false, paths: [] };
    const profiles: Doc<"linkedinNetworkProfiles">[] = [], edges: Doc<"linkedinNetworkEdges">[] = [];
    const headcounts = new Map<string, number>();
    let cursor: string | null = null;
    do {
      const page: PaginationResult<Doc<"linkedinNetworkProfiles">> = await ctx.runQuery(internal.linkedinNetwork.profilesPage, { orgId, paginationOpts: { numItems: 100, cursor } });
      profiles.push(...page.page); cursor = page.isDone ? null : page.continueCursor;
    } while (cursor);
    do {
      const page: PaginationResult<Doc<"linkedinNetworkCompanies">> = await ctx.runQuery(internal.linkedinNetworkMap.companiesPage, { orgId, paginationOpts: { numItems: 500, cursor } });
      for (const company of page.page) if (company.headcount !== null) headcounts.set(company.companyId, company.headcount);
      cursor = page.isDone ? null : page.continueCursor;
    } while (cursor);
    cursor = null;
    do {
      const page: PaginationResult<Doc<"linkedinNetworkEdges">> = await ctx.runQuery(internal.linkedinNetwork.edgesPage, { orgId, paginationOpts: { numItems: 500, cursor } });
      edges.push(...page.page); cursor = page.isDone ? null : page.continueCursor;
    } while (cursor);
    const members = [];
    for (const userId of new Set(edges.map(e => e.userId))) {
      const name = await ctx.runQuery(internal.linkedinNetwork.member, { orgId, userId });
      const owned = edges.filter(e => e.userId === userId);
      if (name && owned.length) members.push({ publicIdentifier: owned[0].memberIdentifier, name, connections: owned.map(e => e.publicIdentifier) });
    }
    return { identifier, stored: profiles.some(p => p.publicIdentifier === identifier && p.jobs.length > 0), paths: warmPaths(profiles, members, identifier, monthNow(Date.now()), headcounts).slice(0, 20) };
  },
});
export const fetchHistory = action({
  args: { contactId: v.string() },
  handler: async (ctx, { contactId }): Promise<{ message: string }> => {
    const caller = await requireCaller(ctx);
    const contact = await callerClient(ctx, caller).getContact(caller.orgId, contactId);
    const identifier = contact && publicIdentifier(contact.linkedinUrl ?? "");
    if (!identifier) throw new ConvexError("Add a LinkedIn profile URL first");
    if (!paidCallsAllowed()) return { message: "Paid job history fetches are switched off on this deployment. Import stored history to explore warm paths locally." };
    const cached = await ctx.runQuery(internal.linkedinNetwork.profile, { orgId: caller.orgId as Id<"organizations">, publicIdentifier: identifier });
    if (cached?.jobs.length) return { message: "Using stored job history." };
    requireRowAccess(caller.access, "contact", "edit", contact);
    const orgId = caller.orgId as Id<"organizations">;
    const key = `warm-history:${orgId}:${identifier}:${new Date().toISOString().slice(0, 10)}`;
    const holdRef = `${key}:hold:${crypto.randomUUID()}`;
    const hold = await ctx.runMutation(internal.credits.hold, { orgId, ref: holdRef, amountMicro: creditsForCost(0.0025) * MICRO, note: "Job history lookup" });
    if (!hold.ok) return { message: "Not enough credits to fetch job history." };
    try {
      const result = await fetchNetworkHistory(ctx, orgId, identifier, key);
      if (!result) return { message: "No job history was returned. Try again later." };
      await ctx.runMutation(internal.linkedinNetwork.saveProfile, { orgId, profile: { publicIdentifier: identifier, jobs: result.jobs, source: result.source } });
      await ctx.runMutation(internal.credits.chargeHeld, { holdRef, ref: `${key}:charge`, amountMicro: creditsForCost(result.costMicro / 1_000_000) * MICRO, note: "Job history", releaseRemainder: true });
      return { message: "Job history saved." };
    } finally {
      await ctx.runMutation(internal.credits.settle, { ref: holdRef, chargeMicro: 0 });
    }
  },
});

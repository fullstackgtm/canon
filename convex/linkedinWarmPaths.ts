import { requireWritableAgent } from "./agentIdentityData";
import { ConvexError, v } from "convex/values";
import { action } from "./_generated/server";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { callerClient, requireCaller, requireRowAccess } from "./records";
import { readBudget } from "./lib/boundedRead";
import { chunk } from "./lib/collections";
import { employerIds, monthNow, publicIdentifier, warmPaths, type NetworkProfile, type WarmPath } from "./lib/linkedin/warmPaths";
import { paidCallsAllowed } from "./lib/treg";
import { fetchNetworkHistory } from "./lib/providers/networkHistory";
import { MICRO, creditsForCost } from "./lib/creditPacks";

export const forContact = action({
  args: { contactId: v.string() },
  handler: async (ctx, { contactId }): Promise<{ identifier: string | null; stored: boolean; paths: WarmPath[]; indexing?: boolean }> => {
    await requireWritableAgent(ctx);
    const caller = await requireCaller(ctx, { read: true });
    const contact = await callerClient(ctx, caller).getContact(caller.orgId, contactId);
    if (!contact) throw new ConvexError("Contact unavailable");
    const identifier = publicIdentifier(contact.linkedinUrl ?? "");
    if (!identifier) return { identifier: null, stored: false, paths: [] };
    const orgId = caller.orgId as Id<"organizations">;
    const prospect = await ctx.runQuery(internal.linkedinNetwork.profile, { orgId, publicIdentifier: identifier });
    if (!prospect?.jobs.length) return { identifier, stored: false, paths: [] };
    let hasMore = true;
    for (let batch = 0; batch < 64 && hasMore; batch++) {
      const res = await ctx.runMutation(internal.linkedinNetwork.indexEmployerBatch, { orgId, scheduleNext: false });
      hasMore = res.hasMore;
    }
    if (hasMore) await ctx.runMutation(internal.linkedinNetwork.scheduleEmployerIndex, { orgId });
    const headcounts = new Map<string, number>();
    const sizes = new Map<string, number>();
    const candidates = new Set<string>();
    const loadEmployers = async (ids: string[], includeCandidates: boolean) => {
      for (const companyIds of chunk(ids, 4)) {
        const companies = await ctx.runQuery(internal.linkedinNetwork.warmEmployers, { orgId, companyIds, candidates: includeCandidates });
        for (const company of companies) {
          if (company.headcount !== null) headcounts.set(company.companyId, company.headcount);
          sizes.set(company.companyId, Math.max(1, company.storedPeople));
          for (const id of company.identifiers) if (id !== identifier && candidates.size < 500) candidates.add(id);
        }
      }
    };
    await loadEmployers(employerIds(prospect), true);
    const edges: Doc<"linkedinNetworkEdges">[] = [];
    for (const identifiers of chunk([...candidates].slice(0, 500), 8)) {
      edges.push(...await ctx.runQuery(internal.linkedinNetwork.warmEdges, { orgId, identifiers }));
      if (edges.length >= 2_000) break;
    }

    const names = new Map<Id<"users">, string>();
    for (const userIds of chunk([...new Set(edges.map((edge) => edge.userId))], 100)) {
      const members = await ctx.runQuery(internal.linkedinNetwork.warmMembers, { orgId, userIds });
      for (const { id, name } of members) names.set(id, name);
    }
    const connections = new Map<string, Set<string>>();
    for (const edge of edges.slice(0, 2_000)) {
      if (!names.has(edge.userId)) continue;
      const key = JSON.stringify([edge.userId, edge.memberIdentifier]);
      const via = connections.get(key) ?? new Set();
      via.add(edge.publicIdentifier);
      connections.set(key, via);
    }
    const members = [...connections].map(([key, ids]) => {
      const [userId, publicIdentifier]: [Id<"users">, string] = JSON.parse(key);
      return { publicIdentifier, name: names.get(userId)!, connections: [...ids] };
    });
    const relevant = new Set([
      ...members.map((member) => member.publicIdentifier),
      ...members.flatMap((member) => member.connections),
    ]);
    const profiles = new Map<string, NetworkProfile>([[identifier, prospect]]);
    const withinBudget = readBudget(700, 8 * 1024 * 1024);
    for (const identifiers of chunk([...relevant].filter((id) => id !== identifier), 6)) {
      const batch = await ctx.runQuery(internal.linkedinNetwork.warmProfiles, { orgId, identifiers });
      const found = batch.filter((profile) => profile !== null);
      if (!found.every(withinBudget)) break;
      for (const profile of found) profiles.set(profile.publicIdentifier, profile);
    }
    const employers = new Map([...profiles].map(([id, profile]) => [id, new Set(employerIds(profile))]));
    const missingSizes = new Set<string>();
    for (const member of members) {
      const companies = employers.get(member.publicIdentifier);
      if (!companies) continue;
      for (const via of member.connections) {
        for (const company of employers.get(via) ?? []) if (!sizes.has(company) && companies.has(company)) missingSizes.add(company);
      }
    }
    await loadEmployers([...missingSizes].slice(0, 200), false);
    return {
      identifier,
      stored: true,
      paths: warmPaths([...profiles.values()], members, identifier, monthNow(Date.now()), headcounts, sizes).slice(0, 20),
      ...(hasMore ? { indexing: true } : {}),
    };
  },
});
export const fetchHistory = action({
  args: { contactId: v.string() },
  handler: async (ctx, { contactId }): Promise<{ saved: boolean; message: string }> => {
    const caller = await requireCaller(ctx);
    const contact = await callerClient(ctx, caller).getContact(caller.orgId, contactId);
    const identifier = contact && publicIdentifier(contact.linkedinUrl ?? "");
    if (!identifier) throw new ConvexError("Add a LinkedIn profile URL first");
    if (!paidCallsAllowed()) return { saved: false, message: "Paid job history fetches are switched off on this deployment. Import stored history to explore warm paths locally." };
    const cached = await ctx.runQuery(internal.linkedinNetwork.profile, { orgId: caller.orgId as Id<"organizations">, publicIdentifier: identifier });
    if (cached?.jobs.length) return { saved: true, message: "Using stored job history." };
    requireRowAccess(caller.access, "contact", "edit", contact);
    const orgId = caller.orgId as Id<"organizations">;
    const key = `warm-history:${orgId}:${identifier}:${new Date().toISOString().slice(0, 10)}`;
    const holdRef = `${key}:hold:${crypto.randomUUID()}`;
    const hold = await ctx.runMutation(internal.credits.hold, { orgId, ref: holdRef, amountMicro: creditsForCost(0.0025) * MICRO, note: "Job history lookup" });
    if (!hold.ok) return { saved: false, message: hold.reason === "workspace_cap" ? "Monthly workspace credit cap reached. Ask an admin to raise it or wait until next month." : "Not enough credits to fetch job history." };
    try {
      const result = await fetchNetworkHistory(ctx, orgId, identifier, key);
      if (!result) return { saved: false, message: "No job history was returned. Try again later." };
      await ctx.runMutation(internal.linkedinNetwork.saveProfile, { orgId, profile: { publicIdentifier: identifier, jobs: result.jobs, source: result.source } });
      await ctx.runMutation(internal.credits.chargeHeld, { holdRef, ref: `${key}:charge`, amountMicro: creditsForCost(result.costMicro / 1_000_000) * MICRO, note: "Job history", releaseRemainder: true });
      return { saved: true, message: "Job history saved." };
    } finally {
      await ctx.runMutation(internal.credits.settle, { ref: holdRef, chargeMicro: 0 });
    }
  },
});

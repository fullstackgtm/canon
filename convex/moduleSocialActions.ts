"use node";
import { v } from "convex/values";
import { internalAction } from "./_generated/server";
import { internal } from "./_generated/api";
import { fakeModel } from "./lib/modules/ai";
import { readAdLibrary, ADS_CALL_USD, ADS_MAX_CALLS } from "./lib/ads/library";
import { searchSocial } from "./lib/social/search";
import { socialSearchRequest, SOCIAL_MAX_USD, type SocialRow } from "../modules/kernel/social.ts";
import { MICRO, creditsForCost } from "./lib/creditPacks";
import { paidCallsAllowed, TregTransportError } from "./lib/treg";
import { searchOff, tregSet, tregToken } from "./lib/providers/key";
import { companyDomain } from "./lib/providers/treg";

export const search = internalAction({
  args: { searches: v.array(v.object({ source: v.string(), query: v.string(), limit: v.number() })), orgId: v.id("organizations"), userId: v.id("users"), module: v.string() },
  handler: async (ctx, a): Promise<SocialRow[][]> => {
    if (!a.searches.length || a.searches.length > 12) throw new Error("A social search step needs 1 to 12 queries.");
    const requests = a.searches.map(socialSearchRequest);
    const fake = fakeModel();
    const amountMicro = fake ? 0 : requests.reduce((sum, r) => sum + (SOCIAL_MAX_USD[r.source] > 0 ? creditsForCost(SOCIAL_MAX_USD[r.source]) * MICRO : 0), 0);
    const holdRef = `pull:${a.orgId}:hold:${crypto.randomUUID()}`;
    if (amountMicro > 0) {
      if (!paidCallsAllowed()) throw new Error("Paid social searches are switched off on this deployment.");
      if (!(await tregSet(ctx, a.orgId))) throw new Error(searchOff());
      const held = await ctx.runMutation(internal.credits.hold, { orgId: a.orgId, ref: holdRef, amountMicro, note: "Pull search step" });
      if (!held.ok) throw new Error(held.reason === "workspace_cap" ? "Monthly workspace credit cap reached. Ask an admin to raise it or wait until next month." : "The workspace needs more credits for this social search step.");
    }
    const token = fake ? undefined : await tregToken(ctx, a.orgId) ?? undefined;
    const domainOf = token ? (name: string) => companyDomain(ctx, { name, meta: { customer: a.orgId, feature: "pull" }, baseUrl: process.env.TREG_BASE_URL }) : undefined;
    const results: SocialRow[][] = [];
    let uncertain = false;
    try {
      for (const request of requests) {
        results.push(await searchSocial(request, { fake, token, orgId: a.orgId, domainOf, onPaid: async (res) => {
          if (res.costMicro === null) {
            if (res.status < 200 || res.status >= 300) return;
            throw new Error("The social provider returned no metered cost.");
          }
          if (res.costMicro > 0) {
            uncertain = true;
            if (!res.callId) throw new Error("The social provider returned a charge without a receipt; its credit reservation is retained.");
            const ref = `pull:${a.orgId}:${res.callId}`;
            const charge = { holdRef, ref, amountMicro: creditsForCost(res.costMicro / 1_000_000) * MICRO, note: `Pull ${request.source} search` };
            try { await ctx.runMutation(internal.credits.chargeHeld, charge); }
            catch (error) {
              await ctx.scheduler.runAfter(0, internal.credits.chargeHeld, { ...charge, releaseRemainder: true });
              throw error;
            }
          }
          uncertain = false;
          await ctx.runMutation(internal.records.recordProviderCall, { orgId: a.orgId, endpoint: `social.search:${request.source}`, feature: "pull", ...(res.callId ? { callId: res.callId } : {}), costMicro: res.costMicro, outcome: res.status >= 200 && res.status < 300 ? "hit" : "miss" });
        } }));
      }
      return results;
    } catch (error) {
      if (error instanceof TregTransportError) uncertain = true;
      throw error;
    } finally {
      // Transport ambiguity and failed receipt settlement retain the hold until its scheduled expiry.
      if (amountMicro > 0 && !uncertain) await ctx.runMutation(internal.credits.settle, { ref: holdRef, chargeMicro: 0 });
    }
  },
});

export const library = internalAction({
  args: { request: v.object({ name: v.optional(v.string()), domain: v.optional(v.string()), pageIds: v.optional(v.array(v.string())), country: v.string() }), orgId: v.id("organizations"), userId: v.id("users"), module: v.string() },
  handler: async (ctx, a): Promise<import("../modules/kernel/ads.ts").AdsResult> => {
    const fake = fakeModel();
    const token = fake ? undefined : await tregToken(ctx, a.orgId) ?? undefined;
    if (!fake && !paidCallsAllowed()) return { pages: [], skipped: "paid sources are off" };
    if (!fake && !token) return { pages: [], skipped: "provider token is missing" };
    const amountMicro = fake ? 0 : ADS_MAX_CALLS * creditsForCost(ADS_CALL_USD) * MICRO;
    const holdRef = `ads_library:${a.orgId}:hold:${crypto.randomUUID()}`;
    if (amountMicro > 0) {
      const held = await ctx.runMutation(internal.credits.hold, { orgId: a.orgId, ref: holdRef, amountMicro, note: "Ad Library read" });
      if (!held.ok) return { pages: [], skipped: held.reason === "workspace_cap" ? "workspace credit cap reached" : "not enough credits" };
    }
    let uncertain = false;
    try {
      const pages = await readAdLibrary(a.request, { fake, token, orgId: a.orgId, onPaid: async (res) => {
          if (res.costMicro === null && (res.status < 200 || res.status >= 300)) return;
          if (res.costMicro === null || !Number.isFinite(res.costMicro) || res.costMicro < 0) {
            uncertain = true;
            throw new Error("The Ad Library provider returned no metered cost.");
          }
          if (res.costMicro > 0) {
            uncertain = true;
            if (!res.callId) throw new Error("The Ad Library provider returned a charge without a receipt; its credit reservation is retained.");
            const ref = `ads_library:${a.orgId}:${res.callId}`;
            const charge = { holdRef, ref, amountMicro: creditsForCost(res.costMicro / 1_000_000) * MICRO, note: "Ad Library read" };
            try { await ctx.runMutation(internal.credits.chargeHeld, charge); }
            catch (error) {
              await ctx.scheduler.runAfter(0, internal.credits.chargeHeld, { ...charge, releaseRemainder: true });
              throw error;
            }
          }
          uncertain = false;
          await ctx.runMutation(internal.records.recordProviderCall, { orgId: a.orgId, endpoint: "ads.library", feature: "ads_library", ...(res.callId ? { callId: res.callId } : {}), costMicro: res.costMicro, outcome: res.status >= 200 && res.status < 300 ? "hit" : "miss" });
        } });
      return { pages, skipped: "" };
    } catch (error) {
      if (error instanceof TregTransportError) uncertain = true;
      return { pages: [], skipped: "provider failed" };
    } finally {
      // Transport ambiguity and failed receipt settlement retain the hold until its scheduled expiry.
      if (amountMicro > 0 && !uncertain) await ctx.runMutation(internal.credits.settle, { ref: holdRef, chargeMicro: 0 });
    }
  },
});

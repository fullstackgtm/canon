/**
 * Find a person's work email through the provider registry (registry.ts): the workspace's own Deepline account when
 * it connected one, then Canon's hosted treg waterfall, with every receipt filed by `meter`. The only place an email
 * lookup runs (tests/providerCensus.test.ts).
 */
import { ConvexError } from "convex/values";
import type { ActionCtx } from "../../_generated/server";
import { internal } from "../../_generated/api";
import type { Id } from "../../_generated/dataModel";
import { createDeeplineClient, DeeplineError, DEEPLINE_EMAIL_ENDPOINT } from "../deepline";
import { verifyAddress, findVerifiedWorkEmail, type EmailStep, type EmailResult, type VerifiedEmail } from "../emailFinder";
import { decryptFromStorage } from "../tokenHelpers";
import { paidCallsAllowed, TregRefusal } from "../treg";
import type { PaidLookupLimit, PaidLookupReservation, PaidLookupReservationId } from "../spendLimits";
import { runChain, type KeySource } from "./registry";
import { meter, resolveFor } from "./meter";
import { tregKey } from "./treg";

/** getleadsio lookups per UTC day across all workspaces: at $0.009 a person found, $1.80 a day at most. */
export const GETLEADS_LOOKUPS_PER_DAY = 200;

/** Clears one step of a background lookup. "spent" answers the paid step when background work has used its share of the month's hits. */
export type BackgroundEmail = (step: EmailStep, email?: string) => Promise<PaidLookupReservationId | "spent" | null>;

/** What a lookup found. `call` is the receipt that carries the answer, when the provider filed one; `paid` marks a Hunter hit. */
export type FoundEmail = { email: string | null; emailStatus?: VerifiedEmail["emailStatus"]; provider: EmailResult["provider"]; paid: boolean; call: Id<"providerCalls"> | null };

/** What a person reads when a lookup is refused. */
export const lookupLimitMessage = (kind: "email" | "phone", limit: PaidLookupLimit) =>
  limit === "shared" ? "Free contact lookups are used up for today. Try again tomorrow, or an admin can buy credits in Settings → Billing & usage to look people up now."
    : limit === "monthly_free" ? `You've used this month's free ${kind} lookups. An admin can buy credits in Settings → Billing & usage for a higher limit.`
      : `${limit === "daily" ? "Daily" : "Monthly"} ${kind} lookup limit reached. Try again ${limit === "daily" ? "tomorrow" : "next month"}.`;

/** `limit` as callers report it: the shared budget is a daily limit, the free allowance a monthly one. */
export const limitPeriod = (limit: PaidLookupLimit) => (limit === "monthly" || limit === "monthly_free" ? "monthly" : "daily");

/** Whether buying credits lifts `limit`. */
export const creditsLift = (limit: PaidLookupLimit) => limit === "shared" || limit === "monthly_free";

/** The daily or monthly allowance of the hosted lookup is used up, or the day's shared budget is; no paid lookup ran. */
export class EmailLookupLimit extends Error {
  readonly limit: "daily" | "monthly";
  readonly buyCredits: boolean;
  constructor(limit: PaidLookupLimit) {
    super(lookupLimitMessage("email", limit));
    this.limit = limitPeriod(limit);
    this.buyCredits = creditsLift(limit);
  }
}

/**
 * Find a work email for one person. Throws ProviderUnavailable when no provider is set up, EmailLookupLimit when the
 * hosted allowance is spent, and the hosted path's TregRefusal. A Deepline failure is never the rep's problem while
 * treg can still answer: it is logged and the lookup moves on.
 */
export async function findWorkEmail(ctx: ActionCtx, a: { orgId: string; fullName: string; domain: string; sources?: readonly KeySource[]; background?: BackgroundEmail }): Promise<FoundEmail> {
  const resolution = await resolveFor(ctx, a.orgId, "email.find", { sources: a.background ? ["deployment"] : a.sources });
  // An address an email from this workspace already failed at is no answer, whichever provider gives it.
  const failed = (email: string): Promise<boolean> => ctx.runQuery(internal.failedEmails.failed, { orgId: a.orgId as Id<"organizations">, email });
  return runChain<FoundEmail>(resolution, async ({ provider }, last) => {
    if (provider === "deepline") return deeplineLookup(ctx, { ...a, failed }, last);
    const r = await hostedLookup(ctx, { ...a, failed });
    return { email: r.email, emailStatus: r.emailStatus, provider: r.provider, paid: Boolean(r.paid), call: null };
  }, (r, error) => console.warn(`${r.provider} email lookup failed: ${error instanceof Error ? error.message.slice(0, 160) : "unknown error"}`));
}

type NotTo = { failed: (email: string) => Promise<boolean> };

async function deeplineLookup(ctx: ActionCtx, a: { orgId: string; fullName: string; domain: string } & NotTo, last: boolean): Promise<FoundEmail | null> {
  const sealed: string | null = await ctx.runQuery(internal.deepline.apiKey, { orgId: a.orgId as Id<"organizations"> });
  if (!sealed) return last ? { email: null, provider: "deepline", paid: false, call: null } : null;
  let r;
  try { r = await createDeeplineClient({ apiKey: await decryptFromStorage(sealed), fetchImpl: fetch }).findWorkEmail({ fullName: a.fullName, domain: a.domain }); }
  catch (error) { throw error instanceof DeeplineError && last ? new ConvexError(error.message) : error; }
  const call = await meter(ctx, { orgId: a.orgId, provider: "deepline", capability: "email.find", endpoint: DEEPLINE_EMAIL_ENDPOINT, callId: r.runId, costMicro: 0, outcome: r.email ? "hit" : "miss" });
  const email = r.email && !await a.failed(r.email) ? r.email : null;
  if (!email && !last) return null;
  return { email, provider: "deepline", paid: false, call };
}

/** Canon's hosted waterfall on treg: a learned pattern's one guess verified, then the free and the paid finders, within the allowances. */
async function hostedLookup(ctx: ActionCtx, a: { orgId: string; fullName: string; domain: string; background?: BackgroundEmail } & NotTo): Promise<VerifiedEmail> {
  const token = await tregKey(ctx, a.orgId, "email.find");
  if (!token) throw new ConvexError("Email lookup is not set up here.");
  const refused: PaidLookupLimit | null = a.background ? null : await ctx.runMutation(internal.records.reserveEmailLookup, { orgId: a.orgId });
  if (refused) throw new EmailLookupLimit(refused);
  const knownPattern = await ctx.runQuery(internal.emailPatterns.read, { domain: a.domain });
  const { background } = a;
  let paidReservation: PaidLookupReservationId | null = null;
  let paidHit = false, spent = false;
  // Until the paid finder answers without a charge, or refuses the call, it may have billed.
  let mayHaveCharged = true;
  try {
    const result = await findVerifiedWorkEmail({ ...a, token, meta: { customer: a.orgId, feature: "find_email" }, baseUrl: process.env.TREG_BASE_URL, knownPattern: knownPattern ?? undefined,
      beforeCall: background && (async (step, email) => {
        // allowPaidFinder has just cleared the paid step.
        if (step !== "paid") await background(step, email);
      }),
      learn: async (pattern) => { await ctx.runMutation(internal.emailPatterns.learn, { domain: a.domain, pattern }); },
      allowFreeFinder: () => ctx.runMutation(internal.populateActions.takeDaily, { provider: "getleadsio", cap: a.background ? GETLEADS_LOOKUPS_PER_DAY / 2 : GETLEADS_LOOKUPS_PER_DAY }),
      allowPaidFinder: async () => {
        if (background) {
          const cleared = await background("paid");
          spent = cleared === "spent";
          if (cleared !== "spent") paidReservation = cleared;
          return !spent;
        }
        const reserved: PaidLookupReservation = await ctx.runMutation(internal.records.reservePaidEmailLookup, { orgId: a.orgId });
        if ("limit" in reserved) throw new EmailLookupLimit(reserved.limit);
        paidReservation = reserved.reservationId;
        return true;
      },
      receipt: async (endpoint, r, hit = r.status === 200) => {
        if (endpoint === "hunter.people.email.find") { paidHit = hit; mayHaveCharged = hit || Boolean(r.costMicro); }
        if (a.background && paidReservation && endpoint === "hunter.people.email.find") {
          await ctx.runMutation(internal.records.settlePaidLookup, { reservationId: paidReservation, hit: mayHaveCharged });
          paidReservation = null;
        }
        await meter(ctx, { orgId: a.orgId, provider: "treg", capability: "email.find", endpoint, callId: r.callId, costMicro: r.costMicro ?? 0, outcome: hit ? "hit" : "miss" });
      },
    });
    // Hunter was never asked, so this is no miss: the person is due again sooner.
    return spent && result.emailStatus !== "valid" ? { ...result, emailStatus: "not_checked" } : result;
  } catch (error) {
    if (error instanceof TregRefusal && !paidHit) mayHaveCharged = false;
    throw error;
  } finally {
    if (paidReservation) await ctx.runMutation(internal.records.settlePaidLookup, { reservationId: paidReservation, hit: paidHit || (!!a.background && mayHaveCharged), mayHaveCharged });
  }
}

/** Check exactly the supplied address. Never search for a replacement. */
export async function verifyExistingEmail(ctx: ActionCtx, orgId: string, email: string) {
  const token = await tregKey(ctx, orgId, "email.verify");
  if (!token || !paidCallsAllowed()) throw new ConvexError("Email verification is unavailable here.");
  const refused = await ctx.runMutation(internal.records.reserveEmailLookup, { orgId });
  if (refused) throw new ConvexError(lookupLimitMessage("email", refused));
  let call: Id<"providerCalls"> | undefined;
  const check = (catchAll: boolean) => verifyAddress({
    token, baseUrl: process.env.TREG_BASE_URL, meta: { customer: orgId, feature: "verify_email" }, timeoutMs: 20_000,
    receipt: async (endpoint, r) => {
      call = await meter(ctx, { orgId, provider: "treg", capability: "email.verify", feature: "verify_email", endpoint,
        callId: r.callId, costMicro: r.costMicro ?? 0, outcome: r.status === 200 ? "hit" : "miss" });
    },
  }, email, catchAll);
  let result = await check(false);
  if (result.emailStatus === "catch_all") result = await check(true);
  if (!call || result.emailStatus === "not_checked") return null;
  return { status: result.emailStatus, found: { provider: result.provider, callId: call } };
}

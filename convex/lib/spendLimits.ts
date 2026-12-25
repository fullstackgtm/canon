import { v } from "convex/values";
import type { Id } from "../_generated/dataModel";
import { EMAIL_VERIFY_MAX_COST_USD, GETLEADS_COST_USD, HUNTER_COST_USD, TREG_EMAIL_ENDPOINT, type EmailStep } from "./emailFinder";
import { PHONE_LOOKUP_MAX_COST_USD, TREG_PHONE_ENDPOINT } from "./phoneFinder";
import { EMAIL_LOOKUPS_PER_DAY, PHONE_LOOKUPS_PER_DAY } from "./providers/registry";
import { freeLookupBudgetCents, lookupAllowance } from "./lookupAllowance";
import { utcMonthWindow } from "./usage";
import { paidLookupHits, phoneCallsToday } from "./providerCallUsage";
import type { MutationCtx } from "../_generated/server";

export const ICP_DERIVATIONS_PER_DAY = 20;
export const WEBSITE_EXTRACTIONS_PER_DAY = 100;
export const DIALER_SESSIONS_PER_USER_DAY = 20;
export const DIALER_SESSIONS_PER_WORKSPACE_DAY = 100;
/** A browser session asks for a fresh login each time its phone connects, so more than the sessions a rep may start. */
export const DIALER_BROWSER_LOGINS_PER_USER_DAY = 60;
export const DIALER_CALLS_PER_USER_DAY = 300;
export const DIALER_CALLS_PER_WORKSPACE_DAY = 1500;
export const DAY_MS = 86_400_000;

/** Called inside the transaction that authorizes the provider work. */
export async function reserveDaily(ctx: MutationCtx, key: string, cap: number, amount = 1, now = Date.now()): Promise<boolean> {
  const windowStart = Math.floor(now / DAY_MS) * DAY_MS;
  const row = await ctx.db.query("moduleRateLimits").withIndex("by_key", (q) => q.eq("key", key)).unique();
  const count = row?.windowStart === windowStart ? row.count : 0;
  if (count + amount > cap) return false;
  const values = { windowStart, count: count + amount, expiresAt: windowStart + DAY_MS };
  if (row) await ctx.db.patch(row._id, values);
  else await ctx.db.insert("moduleRateLimits", { key, ...values });
  return true;
}

/** Like reserveDaily, over a fixed window of `windowMs` instead of a UTC day: for bounding repeated resets, not spend. */
export async function reserveWindow(ctx: MutationCtx, key: string, cap: number, windowMs: number, now = Date.now()): Promise<boolean> {
  return reserveIn(ctx, key, cap, Math.floor(now / windowMs) * windowMs, windowMs);
}

async function reserveIn(ctx: MutationCtx, key: string, cap: number, windowStart: number, windowMs: number): Promise<boolean> {
  const row = await ctx.db.query("moduleRateLimits").withIndex("by_key", (q) => q.eq("key", key)).unique();
  const count = row?.windowStart === windowStart ? row.count : 0;
  if (count + 1 > cap) return false;
  const values = { windowStart, count: count + 1, expiresAt: windowStart + windowMs };
  if (row) await ctx.db.patch(row._id, values);
  else await ctx.db.insert("moduleRateLimits", { key, ...values });
  return true;
}

export type PaidLookupReservationId = Id<"moduleRateLimits">;
export const paidLookupReservationId = v.id("moduleRateLimits");
/** Why a lookup was refused: the workspace's own daily or monthly limit (the smaller month before it pays), or the day's budget free workspaces share. */
export type PaidLookupLimit = "daily" | "monthly" | "monthly_free" | "shared";
export type PaidLookupReservation = { limit: PaidLookupLimit } | { reservationId: PaidLookupReservationId };
type PaidEndpoint = typeof TREG_EMAIL_ENDPOINT | typeof TREG_PHONE_ENDPOINT;

/** The most one hit costs Canon, which a reservation holds until a miss gives it back. */
const HIT_CENTS: Record<PaidEndpoint, number> = {
  [TREG_EMAIL_ENDPOINT]: Math.ceil(HUNTER_COST_USD * 100),
  [TREG_PHONE_ENDPOINT]: Math.ceil(PHONE_LOOKUP_MAX_COST_USD * 100),
};
/** What a lookup may pay besides a Hunter hit: checking addresses, and getleadsio finding the person. */
const CHECKS_CENTS = Math.ceil(EMAIL_VERIFY_MAX_COST_USD * 100);
const FINDER_CENTS = Math.ceil(GETLEADS_COST_USD * 100);
const sharedKey = (day: string) => `lookup:shared:${day}`;
const utcDay = (now: number) => new Date(now).toISOString().slice(0, 10);
const orgOf = (ctx: MutationCtx, orgId: string) => ctx.db.get(orgId as Id<"organizations">);

async function reserveShared(ctx: MutationCtx, cents: number, now: number): Promise<boolean> {
  const day = utcDay(now);
  if (await reserveDaily(ctx, sharedKey(day), freeLookupBudgetCents(), cents, now)) return true;
  console.error(`contact lookups: the free workspaces' budget for ${day} is spent`);
  return false;
}

/** Hold what an email lookup may spend before Hunter, which it pays whether or not it finds an address. */
export async function reserveEmailChecks(ctx: MutationCtx, orgId: string): Promise<boolean> {
  return !lookupAllowance(await orgOf(ctx, orgId)).sharesBudget || reserveShared(ctx, FINDER_CENTS + CHECKS_CENTS, Date.now());
}

export async function reservePhoneLookupSpend(ctx: MutationCtx, orgId: string): Promise<PaidLookupReservation> {
  const now = Date.now(), month = utcMonthWindow(now);
  const day = utcDay(now);
  const dailyKey = `phone:day:${orgId}:${day}`;
  const bucket = (key: string) => ctx.db.query("moduleRateLimits").withIndex("by_key", (q) => q.eq("key", key)).unique();
  const daily = await bucket(dailyKey);
  const dayStart = Math.floor(now / 86_400_000) * 86_400_000;
  const today = daily?.count ?? await phoneCallsToday(ctx, orgId, now);
  if (today >= PHONE_LOOKUPS_PER_DAY) return { limit: "daily" };
  const reservation = await reservePaidLookup(ctx, orgId, TREG_PHONE_ENDPOINT);
  if ("limit" in reservation) return reservation;
  if (daily) await ctx.db.patch(daily._id, { count: today + 1 });
  else await ctx.db.insert("moduleRateLimits", { key: dailyKey, windowStart: dayStart, count: today + 1, expiresAt: month.resetsAt });
  return reservation;
}

/** Hold one paid hit against the workspace's month and, for a free one, the shared day, or say which is spent. Neither changes when it refuses. */
async function reservePaidLookup(ctx: MutationCtx, orgId: string, endpoint: PaidEndpoint, backgroundEmail?: boolean): Promise<PaidLookupReservation>;
async function reservePaidLookup(ctx: MutationCtx, orgId: string, endpoint: PaidEndpoint, backgroundEmail: "check"): Promise<{ limit: PaidLookupLimit } | null>;
async function reservePaidLookup(ctx: MutationCtx, orgId: string, endpoint: PaidEndpoint, backgroundEmail: boolean | "check" = false) {
  const now = Date.now();
  const month = utcMonthWindow(now);
  const key = `lookup:month:${endpoint}:${orgId}:${month.start}`;
  const bucket = await ctx.db.query("moduleRateLimits").withIndex("by_key", (q) => q.eq("key", key)).unique();
  const count = bucket?.count ?? await paidLookupHits(ctx, orgId, endpoint, now);
  const { emailHits, phoneHits, sharesBudget } = lookupAllowance(await orgOf(ctx, orgId));
  const cap = endpoint === TREG_EMAIL_ENDPOINT ? emailHits : phoneHits;
  const spent = count >= (backgroundEmail ? Math.floor(cap / 2) : cap);
  const dayKey = sharedKey(utcDay(now)), half = Math.floor(freeLookupBudgetCents() / 2);
  if (sharesBudget && backgroundEmail === "check") {
    // The day needs room for every step this lookup may still take, or a finder is paid for an address nobody checks.
    const used = await ctx.db.query("moduleRateLimits").withIndex("by_key", q => q.eq("key", dayKey)).unique();
    if ((used?.count ?? 0) + FINDER_CENTS + CHECKS_CENTS + (spent ? 0 : HIT_CENTS[endpoint]) > half) return { limit: "shared" };
  }
  if (spent) return { limit: sharesBudget ? "monthly_free" : "monthly" };
  if (backgroundEmail === "check") return null;
  if (sharesBudget && !(backgroundEmail ? await reserveDaily(ctx, dayKey, half, HIT_CENTS[endpoint], now)
    : await reserveShared(ctx, HIT_CENTS[endpoint], now))) return { limit: "shared" };
  if (bucket) await ctx.db.patch(bucket._id, { count: count + 1 });
  else await ctx.db.insert("moduleRateLimits", { key, windowStart: month.start, count: count + 1, expiresAt: month.resetsAt });
  return { reservationId: await ctx.db.insert("moduleRateLimits", { key: [key, "reservation", ...(sharesBudget ? [endpoint, utcDay(now)] : []), crypto.randomUUID()].join(":"), windowStart: month.start, count: 1, expiresAt: month.resetsAt }) };
}

async function reserveBackgroundEmail(ctx: MutationCtx, orgId: string, step: EmailStep): Promise<PaidLookupLimit | null> {
  const day = utcDay(Date.now());
  const row = await ctx.db.query("emailLookups").withIndex("by_orgId_and_day", q => q.eq("orgId", orgId).eq("day", day)).unique();
  if ((row?.count ?? 0) >= Math.floor(EMAIL_LOOKUPS_PER_DAY / 2)) return "daily";
  const refused = await reservePaidLookup(ctx, orgId, TREG_EMAIL_ENDPOINT, "check");
  // A spent month only rules out Hunter. A lookup that opens with a cheaper step takes none of its hits.
  if (refused && (refused.limit === "shared" || step === "paid")) return refused.limit;
  if (row) await ctx.db.patch(row._id, { count: row.count + 1 });
  else await ctx.db.insert("emailLookups", { orgId, day, count: 1 });
  return null;
}

async function reserveBackgroundCents(ctx: MutationCtx, orgId: string, cents: number) {
  return !lookupAllowance(await orgOf(ctx, orgId)).sharesBudget ||
    reserveDaily(ctx, sharedKey(utcDay(Date.now())), Math.floor(freeLookupBudgetCents() / 2), cents);
}

export async function reserveBackgroundStep(ctx: MutationCtx, orgId: string, step: EmailStep, first: boolean, checked: boolean):
    Promise<{ limit: PaidLookupLimit } | { reservationId?: PaidLookupReservationId }> {
  const limit = first && await reserveBackgroundEmail(ctx, orgId, step);
  if (limit) return { limit };
  // Checks are held once, just before the first one. A finder alone costs no verification allowance.
  const cents = step === "free" ? FINDER_CENTS : step === "verify" && !checked ? CHECKS_CENTS : 0;
  if (cents && !await reserveBackgroundCents(ctx, orgId, cents)) return { limit: "shared" };
  return step === "paid" ? reservePaidLookup(ctx, orgId, TREG_EMAIL_ENDPOINT, true) : {};
}

export function reservePaidEmailLookupSpend(ctx: MutationCtx, orgId: string): Promise<PaidLookupReservation> {
  return reservePaidLookup(ctx, orgId, TREG_EMAIL_ENDPOINT);
}

/** Close a reservation. A miss gives the hold back; `mayHaveCharged` keeps the shared part when nothing proves the provider didn't bill. */
export async function settlePaidLookupSpend(ctx: MutationCtx, reservationId: PaidLookupReservationId, hit: boolean, mayHaveCharged = false): Promise<void> {
  const reservation = await ctx.db.get(reservationId);
  if (!reservation || reservation.count !== 1 || !reservation.key.startsWith("lookup:month:") || !reservation.key.includes(":reservation:")) return;
  if (!hit) {
    const [monthKey, held] = reservation.key.split(":reservation:") as [string, string];
    await giveBack(ctx, monthKey, 1);
    // Only a reservation that holds some of the shared budget names its endpoint and day.
    const [endpoint, day] = held.split(":");
    if (!mayHaveCharged && endpoint && day && endpoint in HIT_CENTS) await giveBack(ctx, sharedKey(day), HIT_CENTS[endpoint as PaidEndpoint]);
  }
  await ctx.db.patch(reservationId, { count: 0 });
}

async function giveBack(ctx: MutationCtx, key: string, amount: number): Promise<void> {
  const row = await ctx.db.query("moduleRateLimits").withIndex("by_key", (q) => q.eq("key", key)).unique();
  if (row) await ctx.db.patch(row._id, { count: Math.max(0, row.count - amount) });
}

import { ConvexError } from "convex/values";
import { paidCallsAllowed, tregCall, type TregMeta, type TregReceipt } from "./treg.ts";

/** Work email for one contact, on demand (when a rep acts on the contact). */
export type EmailResult = {
  email: string | null;
  status: "found" | "not_found";
  provider: "treg:hunter" | "treg:getleadsio" | "treg:millionverifier" | "treg:bounceban" | "deepline";
  /** USD millionths treg charged. */
  costMicro: number;
  /** `X-Treg-Call-Id`, to reconcile against treg's usage/by-tag ledger. */
  callId?: string;
  /** The finder's own verdict on the address it found (Hunter's `verification.status`), when it gave one. */
  verdict?: "valid" | "catch_all";
};

/** A full name as first name and the rest, or null when it is one word: email finders need both. */
export function splitFullName(fullName: string): { first: string; last: string } | null {
  const [first, ...rest] = fullName.trim().split(/\s+/);
  return first && rest.length ? { first, last: rest.join(" ") } : null;
}

export const EMAIL_PATTERNS = ["first.last", "flast", "first", "firstlast", "firstl", "first_last", "last"] as const;
export const VERIFY_COST_USD = 0.00178;
export const CATCH_ALL_COST_USD = 0.004;
/** The most one Hunter hit may cost. */
export const HUNTER_COST_USD = 0.25;
/** What one person found by getleadsio costs; a miss is free. treg refuses the call when the ceiling is lower, so a price rise shows as refusals. */
export const GETLEADS_COST_USD = 0.009;

/**
 * Every address one lookup may verify: the learned pattern's guess, getleadsio's answer, and Hunter's answer
 * unless Hunter called it valid. Each is checked at most once: MillionVerifier, then BounceBan on a catch-all.
 */
export const EMAIL_LOOKUP_MAX_VERIFIED_ADDRESSES = 3;
export const EMAIL_VERIFY_MAX_COST_USD = EMAIL_LOOKUP_MAX_VERIFIED_ADDRESSES * (VERIFY_COST_USD + CATCH_ALL_COST_USD);
/** Leaves out GETLEADS_COST_USD: it would raise the smallest credit cap an automation may set, and stop saved rules that use today's. */
export const EMAIL_LOOKUP_MAX_COST_USD = EMAIL_VERIFY_MAX_COST_USD + HUNTER_COST_USD;

export type EmailStep = "free" | "paid" | "verify";
export type EmailPattern = typeof EMAIL_PATTERNS[number];
export type VerifiedEmail = { email: string | null; emailStatus: "valid" | "catch_all" | "invalid" | "not_checked"; provider: EmailResult["provider"]; callId?: string; /** A Hunter hit: it spent a slot of the monthly allowance. */ paid?: boolean };
const namePart = (s: string) => s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^a-z]/g, "");
/** A person's address under each pattern, a known pattern first. A found address is matched against them to learn its domain's pattern. */
export function emailGuesses(fullName: string, domain: string, known?: string) {
  const name = splitFullName(fullName);
  if (!name) return [];
  const first = namePart(name.first), last = namePart(name.last);
  if (!first || !last) return [];
  const local: Record<EmailPattern, string> = { "first.last": `${first}.${last}`, flast: `${first[0]}${last}`, first, firstlast: `${first}${last}`, firstl: `${first}${last[0]}`, first_last: `${first}_${last}`, last };
  const patterns = [...new Set([...(EMAIL_PATTERNS.includes(known as EmailPattern) ? [known as EmailPattern] : []), ...EMAIL_PATTERNS])];
  // Finders answer in lower case; guesses match them so a verdict or a learned pattern carries across.
  const host = domain.trim().toLowerCase();
  return patterns.map((pattern) => ({ pattern, email: `${local[pattern]}@${host}` }));
}

export async function verifyAddress(opts: {
  token: string; meta: TregMeta; baseUrl?: string; fetchImpl?: typeof fetch; timeoutMs: number;
  beforeCall?: (step: EmailStep, email?: string) => Promise<void>;
  receipt: (endpoint: string, receipt: TregReceipt) => Promise<void>;
}, email: string, catchAll: boolean): Promise<VerifiedEmail & { pending?: boolean }> {
  if (!paidCallsAllowed()) return { email: null, emailStatus: "not_checked", provider: "treg:millionverifier" };
  const endpoint = catchAll ? "bounceban.people.email.verify" : "millionverifier.people.email.verify";
  await opts.beforeCall?.("verify", email);
  const res = await tregCall({ ...opts, endpoint, query: catchAll ? { email } : { email, timeout: "5" }, timeoutMs: opts.timeoutMs, maxCostUsd: catchAll ? CATCH_ALL_COST_USD : VERIFY_COST_USD, onResponse: (r) => opts.receipt(endpoint, r) });
  if (res.status !== 200) throw new Error("Email verification unavailable.");
  const body = res.body as { result?: string; status?: string; is_accept_all?: boolean };
  let emailStatus: VerifiedEmail["emailStatus"] = "not_checked";
  if (catchAll) {
    if (body?.status === "success") {
      if (body.result === "deliverable") emailStatus = "valid";
      else if (body.result === "undeliverable") emailStatus = "invalid";
      else if (body.result === "catch_all" || (body.result === "risky" && body.is_accept_all === true)) emailStatus = "catch_all";
    }
  } else if (body?.result === "catch_all" || body?.is_accept_all === true) emailStatus = "catch_all";
  else if (body?.result === "ok") emailStatus = "valid";
  else if (body?.result === "invalid" || body?.result === "disposable") emailStatus = "invalid";
  return { ...(catchAll && body?.status === "verifying" ? { pending: true } : {}), email: emailStatus === "valid" ? email : null, emailStatus, provider: catchAll ? "treg:bounceban" : "treg:millionverifier", ...(res.callId ? { callId: res.callId } : {}) };
}

/**
 * Both on-demand email and company people use this waterfall:
 * 1. a domain with a learned pattern verifies that one guess (cheaper than any finder);
 * 2. getleadsio, which takes none of the workspace's paid hits ("free" below); its answer carries no verdict and is verified once;
 * 3. Hunter, billed only on a hit, whose own verdict stands: `valid` needs no check, `accept_all` goes straight to
 *    BounceBan, and an answer without one is verified once.
 * Only a valid address is returned; an unresolved catch-all is never saved (docs/credits.md). There is no sweep over
 * guessed addresses: on dev, seven guesses took ~19 s and cost more than the Hunter hit after them. A found address
 * that matches a pattern teaches its domain that pattern, so the next person there costs one verification.
 */
export async function findVerifiedWorkEmail(opts: {
  token: string; fullName: string; domain: string; meta: TregMeta; knownPattern?: string;
  learn: (pattern: EmailPattern) => Promise<void>;
  beforeCall?: (step: EmailStep, email?: string) => Promise<void>;
  /** An address an email already failed at: never checked, so nothing is paid for it, and never the answer. */
  failed?: (email: string) => Promise<boolean>;
  allowFreeFinder: () => Promise<boolean>; allowPaidFinder: () => Promise<boolean>;
  receipt: (endpoint: string, receipt: TregReceipt, hit?: boolean) => Promise<void>;
  baseUrl?: string; fetchImpl?: typeof fetch;
}): Promise<VerifiedEmail> {
  if (!paidCallsAllowed()) return { email: null, emailStatus: "not_checked", provider: "treg:millionverifier" };
  const deadline = Date.now() + 45_000;
  const timeout = () => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error("Email lookup time budget reached.");
    return Math.min(20_000, remaining);
  };
  let pending = false;
  // Each address is verified at most once per lookup: a finder that returns the guess already checked reuses its verdict.
  const verdicts = new Map<string, VerifiedEmail>();
  // MillionVerifier can't tell. It isn't asked again, but that rejects nothing: Hunter's or BounceBan's word on the address counts.
  const undecided = (v?: VerifiedEmail) => v?.emailStatus === "not_checked" && v.provider === "treg:millionverifier";
  let catchAll = false;
  const check = async (email: string, knownCatchAll = false): Promise<VerifiedEmail> => {
    const prior = verdicts.get(email);
    if (prior && !(knownCatchAll && undecided(prior))) return prior;
    if (await opts.failed?.(email)) {
      const dead: VerifiedEmail = { email: null, emailStatus: "invalid", provider: "treg:millionverifier" };
      verdicts.set(email, dead);
      return dead;
    }
    let result: VerifiedEmail = knownCatchAll ? { email: null, emailStatus: "catch_all", provider: "treg:hunter" } : await verifyAddress({ ...opts, timeoutMs: timeout() }, email, false);
    if (result.emailStatus === "catch_all") {
      catchAll = true;
      const resolved = await verifyAddress({ ...opts, timeoutMs: timeout() }, email, true);
      pending ||= !!resolved.pending;
      result = resolved;
    }
    verdicts.set(email, result);
    return result;
  };
  const guesses = emailGuesses(opts.fullName, opts.domain, opts.knownPattern);
  const learnFrom = async (email: string) => {
    const pattern = guesses.find((g) => g.email === email)?.pattern;
    if (pattern) await opts.learn(pattern);
  };

  const known = guesses.find((g) => g.pattern === opts.knownPattern);
  if (known) {
    const result = await check(known.email);
    if (result.emailStatus === "valid") { await opts.learn(known.pattern); return { ...result, email: known.email }; }
  }

  let unverified: unknown, unanswered: unknown;
  if (await opts.allowFreeFinder()) {
    await opts.beforeCall?.("free");
    const timeoutMs = timeout();
    let found: EmailResult | null = null;
    // What treg charged, known before the answer is read: an answer that breaks off is still on the record at its cost.
    const billed: { receipt: TregReceipt } = { receipt: { status: 0, callId: null, costMicro: 0 } };
    try { found = await findWorkEmailViaGetleads({ ...opts, timeoutMs, onResponse: async (r) => { billed.receipt = { ...r, costMicro: r.costMicro ?? 0 }; } }); }
    catch (error) {
      // The failed call is on the record as a miss, not lost; the paid finder can still answer.
      console.warn(error instanceof Error ? error.message.slice(0, 200) : "getleadsio email lookup failed");
      unanswered = error;
      await opts.receipt(GETLEADS_EMAIL_ENDPOINT, billed.receipt, false);
    }
    if (found) {
      await opts.receipt(GETLEADS_EMAIL_ENDPOINT, { status: 200, callId: found.callId ?? null, costMicro: found.costMicro }, Boolean(found.email));
      if (found.email) {
        const result = await check(found.email).catch((error: unknown) => {
          // A refusal to go on (ConvexError) ends the lookup. A verifier outage doesn't: Hunter brings its own verdict.
          if (error instanceof ConvexError) throw error;
          unverified = error;
          return null;
        });
        // Anything short of valid goes on to Hunter, which bills only on a hit.
        if (result?.emailStatus === "valid") { await learnFrom(found.email); return { ...result, email: found.email }; }
      }
    }
  }

  if (await opts.allowPaidFinder()) {
    await opts.beforeCall?.("paid");
    const found = await findWorkEmailViaTreg({ ...opts, timeoutMs: timeout() });
    await opts.receipt(TREG_EMAIL_ENDPOINT, { status: 200, callId: found.callId ?? null, costMicro: found.costMicro }, Boolean(found.email));
    if (found.email) {
      // A live verdict from this lookup outranks Hunter's stored one: an address just rejected is never returned as valid.
      const live = verdicts.get(found.email);
      const result: VerifiedEmail = (undecided(live) ? undefined : live) ?? (found.verdict === "valid" && !await opts.failed?.(found.email)
        ? { email: found.email, emailStatus: "valid", provider: "treg:hunter", ...(found.callId ? { callId: found.callId } : {}) }
        : await check(found.email, found.verdict === "catch_all"));
      if (result.emailStatus === "valid") { await learnFrom(found.email); return { ...result, email: found.email, provider: "treg:hunter", paid: true }; }
    }
  } else if (unanswered) throw unanswered; // No finder answered. That is an outage, not a miss.
  // An address nobody could check is no miss: the caller tries again sooner.
  if (unverified) throw unverified;
  return { email: null, emailStatus: pending && opts.beforeCall ? "not_checked" : catchAll ? "catch_all" : "invalid", provider: "treg:millionverifier" };
}

export const TREG_EMAIL_ENDPOINT = "hunter.people.email.find";

/**
 * The same lookup through treg.to's Hunter endpoint (1 Hunter credit, billed
 * by treg in USD only when an email is found). `meta` must carry
 * `customer=<orgId>` so treg attributes the spend to the workspace.
 */
export async function findWorkEmailViaTreg(opts: {
  token: string;
  fullName: string;
  domain: string;
  meta: TregMeta;
  idempotencyKey?: string;
  timeoutMs?: number;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
}): Promise<EmailResult> {
  const res = await tregCall({
    token: opts.token,
    endpoint: TREG_EMAIL_ENDPOINT,
    query: { full_name: opts.fullName, domain: opts.domain },
    meta: opts.meta,
    idempotencyKey: opts.idempotencyKey,
    timeoutMs: opts.timeoutMs,
    // One Hunter search credit is a few cents; refuse anything far above that.
    maxCostUsd: HUNTER_COST_USD,
    baseUrl: opts.baseUrl,
    fetchImpl: opts.fetchImpl,
  });
  const meter = { provider: "treg:hunter" as const, costMicro: res.costMicro ?? 0, ...(res.callId ? { callId: res.callId } : {}) };
  // Hunter answers a miss with 404 or with `data.email: null`; both are free.
  if (res.status === 404) return { email: null, status: "not_found", ...meter };
  if (res.status < 200 || res.status >= 300) {
    throw new Error(`treg Hunter email lookup failed: HTTP ${res.status} ${JSON.stringify(res.body).slice(0, 200)}`);
  }
  const data = (res.body as { data?: { email?: unknown; verification?: { status?: string } | null } } | null)?.data;
  const raw = typeof data?.email === "string" && data.email.includes("@") ? data.email.toLowerCase() : null;
  const email = raw && data?.verification?.status !== "invalid" ? raw : null;
  // Hunter verifies what it returns: `valid`, or `accept_all` on a catch-all domain. `unknown` or none is no verdict.
  const verdict = data?.verification?.status === "valid" ? "valid" : data?.verification?.status === "accept_all" ? "catch_all" : undefined;
  return { email, status: email ? "found" : "not_found", ...meter, ...(email && verdict ? { verdict } : {}) };
}

export const GETLEADS_EMAIL_ENDPOINT = "getleadsio.people.enrich.from_person";

/**
 * The same lookup through getleadsio's person enrich: name + domain -> work
 * email. Billed when it finds the person, even without an address, at about a
 * third of Hunter's price; callers cap the lookups per day.
 */
export async function findWorkEmailViaGetleads(opts: {
  token: string;
  fullName: string;
  domain: string;
  meta: TregMeta;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  onResponse?: (receipt: TregReceipt) => Promise<void>;
}): Promise<EmailResult> {
  const name = splitFullName(opts.fullName);
  const provider = "treg:getleadsio" as const;
  if (!name) return { email: null, status: "not_found", provider, costMicro: 0 };
  const res = await tregCall({
    token: opts.token,
    endpoint: GETLEADS_EMAIL_ENDPOINT,
    body: { items: [{ first_name: name.first, last_name: name.last, email_domain: opts.domain }] },
    meta: opts.meta,
    maxCostUsd: GETLEADS_COST_USD,
    baseUrl: opts.baseUrl,
    fetchImpl: opts.fetchImpl,
    timeoutMs: opts.timeoutMs,
    onResponse: opts.onResponse,
  });
  if (res.status !== 200) throw new Error(`getleadsio email lookup failed: HTTP ${res.status} ${JSON.stringify(res.body).slice(0, 200)}`);
  const hit = (res.body as { results?: Array<{ success?: boolean; email?: unknown; data?: { work_email?: unknown } | null }> } | null)?.results?.[0];
  // The catalog's answer has `data.work_email`; answers in October 2026 had `email` on the result itself.
  const raw = hit?.success ? hit.data?.work_email ?? hit.email : null;
  const email = typeof raw === "string" && raw.includes("@") ? raw.toLowerCase() : null;
  return { email, status: email ? "found" : "not_found", provider, costMicro: res.costMicro ?? 0, ...(res.callId ? { callId: res.callId } : {}) };
}

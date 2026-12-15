/**
 * Forecast (docs/module-plans/forecast.md): each person's call for the period, rolled up their manager chain beside
 * Canon's own numbers from the deals closing in it. The arithmetic is engine.ts, golden-tested; this file reads,
 * shapes and writes. Periods are the workspace's fiscal quarters (the kit's pacing.ts, bundled).
 */
import type { CallContext, CallFunctions, Intent, ReadDoc, RecordChange } from "../../kernel/calls.ts";
import { lastDay, periodOf, shiftPeriod } from "../../kernel/pacing.ts";
import { accuracyOf, categoryOf, DEFAULT_RISK_SETTINGS, flow, hasStanding, moves, risksOf, rollup, standingOf, systemNumbers, tree, type Adjustment, type Deal, type DealChange, type Member, type Submission, type Team, type Version } from "./engine.ts";
import { adjustmentHistory, frozen, historyCalls, openHistory, snapshot } from "./history.ts";
import { addMoney, amountIn, currencyOf, merge, moneyText, nativePrice, numbersOf, totals } from "./money.ts";

type Settings = { cadenceDay: number };
const DEFAULTS: Settings = { cadenceDay: 1 };
const settingsOf = (doc: ReadDoc | null | undefined): Settings => ({ ...DEFAULTS, ...((doc?.data ?? {}) as Partial<Settings>) });
const today = (ctx: CallContext) => new Date(ctx.now).toISOString().slice(0, 10);

/** The week a day falls in, named by its first day: the last `cadenceDay` (1 Monday … 7 Sunday) on or before it. */
export function weekOf(day: string, cadenceDay: number): string {
  const d = new Date(`${day}T00:00:00Z`);
  const iso = ((d.getUTCDay() + 6) % 7) + 1;
  d.setUTCDate(d.getUTCDate() - ((iso - cadenceDay + 7) % 7));
  return d.toISOString().slice(0, 10);
}

/** A fiscal quarter as a period doc's data: its key ("2026-Q4"), label, first and last day. */
function quarterOf(day: string, fyStart: number) {
  const p = periodOf(day, "quarter", fyStart);
  return { period: p.key, label: p.label, start: p.start, end: lastDay(p) };
}

const unitOf = (ctx: CallContext) => currencyOf(ctx.workspace?.currency);
function requiredCurrency(ctx: CallContext) {
  const currency = unitOf(ctx);
  if (!currency) throw new Error("Set the workspace currency before recording a forecast.");
  return currency;
}

function liveNumbers(ctx: CallContext, reads: Record<string, unknown>, deals: Deal[], members: string[], includeOmittedOpen = false) {
  const numbers = systemNumbers(deals, members, unitOf(ctx), includeOmittedOpen);
  // The same gate as stored sums distinguishes a known empty list from a possibly denied deal read.
  if (!deals.length && !reads.access && ctx.caller.role !== "admin" && ctx.caller.role !== "system") {
    for (const n of numbers.values()) n.incomplete = "empty";
  }
  return numbers;
}

// A closed period can also carry an unverified pre-upgrade total. Return only the calendar on live pages.
function calendar(period: ReadDoc) {
  const { period: key, label, start, end, grain, status } = period.data;
  return { period: key, label, start, end, grain, status };
}

function myCall(ctx: CallContext, reads: Record<string, unknown>, period: ReadDoc) {
  const me = ctx.caller.userId;
  const week = weekOf(today(ctx), settingsOf(reads.settings as ReadDoc | null).cadenceDay);
  const key = `${period.data.period}|${week}|${me}`;
  const sub = (reads.subs as ReadDoc[]).find((s) => s.key === key);
  return { me, week, key, sub };
}

function personal(ctx: CallContext, reads: Record<string, unknown>, period: ReadDoc) {
  const me = ctx.caller.userId;
  const source = reads.deals as Deal[];
  // Do not reveal who owns a deal or when it closes by including it in a filtered list.
  const blocked = source.some((d) => !("ownerId" in d) || !("closeDate" in d));
  const deals = blocked ? [] : source.filter((d) => d.ownerId === me && d.closeDate &&
    d.closeDate >= String(period.data.start) && d.closeDate <= String(period.data.end));
  const total = liveNumbers(ctx, reads, deals, [me]).get(me)!;
  if (blocked) total.incomplete = "fields";
  return { deals, numbers: numbersOf(total) };
}

function submit(ctx: CallContext, reads: Record<string, unknown>, capture: boolean) {
  const period = reads.period as ReadDoc | null;
  if (!period) throw new Error("Pick a period first.");
  if (period.data.status === "closed") throw new Error("That period is closed.");
  const currency = requiredCurrency(ctx);
  const { call, upside, note } = ctx.args;
  if (typeof call !== "number" || !Number.isSafeInteger(call) || call < 0) throw new Error("Give your call as an amount.");
  if (upside != null && !Number.isSafeInteger(upside)) throw new Error("Give upside as an amount.");
  const { me, week, key, sub } = myCall(ctx, reads, period);
  // Patch plans expose every proposed write to workspace reviewers. Only a direct submission reads any deals.
  const numbers = capture ? personal(ctx, reads, period).numbers : null;
  const hasSnapshot = !!reads.access && numbers !== null && numbers.openCount !== null;
  const identity = { period: period.data.period, week, member: me, submittedAt: ctx.now };
  const data = {
    ...identity, currency, call, ...(upside != null ? { upside } : {}), ...(typeof note === "string" && note ? { note } : {}),
    hasSnapshot,
  };
  // Approving a draft replays the writes. Check the named quarter even when the original request used "current".
  const expect = [
    { collection: "periods", key: period.key, version: period.version },
    { collection: "memberCalls", key, version: sub?.version ?? null },
  ];
  const intents: Intent[] = [{ op: "put", collection: "memberCalls", key, data, expect }];
  if (sub?.data.status !== "submitted") intents.push({ op: "transition", machine: "submission", name: "submit", key });
  if (hasSnapshot) intents.push(snapshot("call", `call|${key}`, { ...identity, ...frozen(numbers) }));
  return { intents, value: {
    call, currency, week, hasSnapshot, ...(numbers ? { scope: numbers.scope } : {}), callText: moneyText(currency, call),
    upsideText: upside == null ? "" : ` with ${moneyText(currency, upside)} upside`,
  } };
}

const categoryLabel = { won: "Closed won", commit: "Commit", best_case: "Best case", pipeline: "Pipeline", omit: "Omitted", lost: "Closed lost" };
const excludedWins = (count: number) => `${count} ${count === 1 ? "win" : "wins"} excluded`;
function detail(d: Deal) {
  return {
    id: d.id, name: d.name ?? "", ...nativePrice(d), closeDate: d.closeDate ?? null, stage: d.stage ?? null,
    category: hasStanding(d) ? categoryLabel[categoryOf(d)] : "Unavailable",
    open: hasStanding(d) ? !d.isClosed && !d.isWon : null,
  };
}

function sameUnit(doc: ReadDoc, currency: string | null) {
  return !!currency && doc.data.currency === currency;
}

/** Roll up only calls and adjustments entered in the current unit. Older entries remain in History. */
function weekOfPeriod(ctx: CallContext, reads: Record<string, unknown>, period: ReadDoc) {
  const settings = settingsOf(reads.settings as ReadDoc | null);
  const week = weekOf(today(ctx), settings.cadenceDay);
  const currency = unitOf(ctx);
  const users = reads.users as Array<Member & { isActive?: boolean }>;
  const parent = tree(users, (reads.teams as Team[]) ?? []);
  const names = new Map(users.map((u) => [u.id, u.name ?? u.id]));
  const numbers = liveNumbers(ctx, reads, reads.deals as Deal[], users.map((u) => u.id));
  const thisWeek = (reads.subs as ReadDoc[]).filter((x) => x.data.week === week && x.data.status === "submitted");
  const subs: Submission[] = thisWeek.filter((s) => sameUnit(s, currency)).map((x) => ({ member: String(x.data.member), call: Number(x.data.call) }));
  const stale = new Set(thisWeek.filter((s) => !sameUnit(s, currency)).map((s) => String(s.data.member)));
  const latest = new Map<string, ReadDoc>();
  for (const a of adjustmentHistory(reads)) {
    const key = `${a.data.by}|${a.data.member}`;
    if (a.data.week === week && a.updatedAt >= (latest.get(key)?.updatedAt ?? 0)) latest.set(key, a);
  }
  const adjs: Adjustment[] = [];
  const staleAdjustments = new Set<string>();
  for (const a of latest.values()) {
    const member = String(a.data.member), by = String(a.data.by);
    if (parent.get(member) !== by) continue;
    if (sameUnit(a, currency) && Number.isSafeInteger(a.data.to)) adjs.push({ by, member, field: "call", to: Number(a.data.to), at: a.updatedAt });
    else staleAdjustments.add(member);
  }
  const targets = new Map<string, number>();
  const plan = (reads.plan as Array<{ fyStart?: number; repMonths?: Record<string, number[]> }> | undefined)?.[0];
  if (plan?.repMonths) {
    const fy = plan.fyStart ?? 1, [, m0] = String(period.data.start).split("-").map(Number);
    const first = (m0 - fy + 12) % 12;
    for (const [rep, months] of Object.entries(plan.repMonths)) targets.set(rep, months.slice(first, first + 3).reduce(addMoney, 0));
  }
  const rows = rollup(parent, numbers, subs, adjs, targets);
  return { settings, week, users, parent, names, numbers, rows, stale, staleAdjustments, submitted: new Set(subs.map((x) => x.member)) };
}

/** A deal's people as Insights lists them: on the deal, and how many of them activity has named. */
function onDeal(team: Array<{ id: string; name?: string | null; title?: string | null; role?: string | null }>, acts: Array<{ at?: number | null; personId?: string | null }>) {
  const last = new Map<string, number>();
  for (const a of acts) if (a.personId && typeof a.at === "number" && a.at > (last.get(a.personId) ?? -Infinity)) last.set(a.personId, a.at);
  const rows = team.map((p) => ({ id: p.id, name: p.name ?? "", title: p.title ?? null, role: p.role ? p.role.replace(/_/g, " ") : null, lastAt: last.get(p.id) ?? null }));
  return { team: rows, onDeal: rows.length, engaged: rows.filter((r) => r.lastAt !== null).length };
}

export const calls: CallFunctions = {
  ...historyCalls,
  /**
   * Keep the current and next fiscal quarters open, and the `current` period doc naming the quarter today is in, which
   * every page reads when its URL names no period.
   */
  openPeriods(ctx, reads) {
    const fyStart = ctx.workspace?.fiscalYearStartMonth || 1;
    const day = today(ctx);
    const now = quarterOf(day, fyStart);
    const next = quarterOf(shiftPeriod(periodOf(day, "quarter", fyStart), "quarter", 1, fyStart).start, fyStart);
    const have = new Map((reads.periods as ReadDoc[]).map((p) => [p.key, p]));
    const intents: Intent[] = [openHistory(ctx.now)];
    for (const q of [now, next]) {
      if (!have.has(q.period)) intents.push({ op: "put", collection: "periods", key: q.period, data: { ...q, grain: "quarter", status: "open" }, expect: [{ collection: "periods", key: q.period, version: null }] });
    }
    const cur = have.get("current");
    // Rewritten when the quarter turns, or when it predates its `alias` mark (1.3.0), which keeps it out of the period lists.
    if (!cur || cur.data.period !== now.period || cur.data.alias !== true) {
      intents.push({ op: "put", collection: "periods", key: "current", data: { ...now, grain: "quarter", status: "open", alias: true }, expect: [{ collection: "periods", key: "current", version: cur?.version ?? null }] });
    }
    return { intents };
  },

  /**
   * The Team page: the caller (or the member drilled into) and each direct report, with Canon's numbers from the
   * period's deals, their calls this week after the caller's adjustments, and their targets.
   */
  team(ctx, reads) {
    const period = reads.period as ReadDoc | null;
    if (!period) return { value: { rows: [], root: null, period: null } };
    const { week, parent, names, numbers, rows, submitted, stale, staleAdjustments } = weekOfPeriod(ctx, reads, period);
    const rootId = typeof ctx.args.member === "string" && rows.has(ctx.args.member) ? ctx.args.member : ctx.caller.userId;
    if (!rows.has(rootId)) return { value: { rows: [], root: null, period: calendar(period), week } };
    const children = (m: string) => [...parent].filter(([, p]) => p === m).map(([id]) => id);
    const shape = (member: string) => {
      const row = rows.get(member)!;
      const reports = children(member), due = !submitted.has(member);
      const missing = reports.filter((id) => stale.has(id) || staleAdjustments.has(id)).length;
      const statusLabel = !row.currency ? "Workspace currency unavailable" : stale.has(member) ? `Resubmit in ${row.currency}` : due ? "Update required" : "Submitted";
      return {
        ...row, period: period.data.period, week, person: true, isReport: !!row.currency && parent.get(member) === ctx.caller.userId,
        subKey: `${period.data.period}|${week}|${member}`,
        name: names.get(member) ?? member, reports: reports.length, hasReports: reports.length > 0,
        target: row.currency ? row.target : null,
        reportsCall: row.currency && reports.some((id) => rows.get(id)?.adjustedCall != null) ? row.reportsCall : null,
        reportsCallUnadjusted: row.currency && reports.some((id) => rows.get(id)?.call != null) ? row.reportsCallUnadjusted : null,
        reportsNote: missing ? `Calls or adjustments for ${missing} ${missing === 1 ? "report" : "reports"} need a currency update.` : "",
        status: due ? "due" : "submitted", statusLabel: staleAdjustments.has(member) ? `${statusLabel} · old adjustment excluded` : statusLabel,
      };
    };
    const top = shape(rootId);
    const list = [top, ...children(rootId).map(shape)];
    const unowned = numbers.get(null);
    if (unowned && !parent.get(rootId)) {
      list.push({ ...top, ...numbersOf(unowned), member: "unassigned", name: "Unassigned (no Canon owner)", target: null, call: null, adjustedCall: null,
        adjusted: false, reportsCall: null, reportsCallUnadjusted: null, reportsNote: "", gap: null, coverage: null, commitShare: null,
        status: "none", statusLabel: "Not forecast", reports: 0, hasReports: false, isReport: false, person: false });
    }
    return { value: { currency: top.currency, period: calendar(period), week, root: top, rows: list } };
  },

  mine(ctx, reads) {
    const period = reads.period as ReadDoc | null;
    if (!period) return { value: { member: ctx.caller.userId, deals: [], period: null } };
    const { week, sub } = myCall(ctx, reads, period);
    const { deals, numbers } = personal(ctx, reads, period);
    const submitted = sub?.data.status === "submitted";
    const current = sub && sameUnit(sub, numbers.currency);
    return { value: {
      member: ctx.caller.userId, period: calendar(period), week, ...numbers, deals: deals.map(detail),
      call: submitted && current ? sub.data.call : null, upside: current ? sub.data.upside ?? null : null, note: sub?.data.note ?? null,
      status: submitted && current ? "submitted" : "due",
      statusLabel: !numbers.currency ? "Workspace currency unavailable" : submitted && !current ? `Resubmit in ${numbers.currency}. See History for the previous call.` : submitted ? "Submitted" : "Update required",
    } };
  },

  saveCall(ctx, reads) {
    const { intents, value } = submit(ctx, reads, true);
    const snapshotText = value.hasSnapshot
      ? "Deal snapshot saved."
      : "No deal snapshot saved. Resubmit the full call this week if you have snapshot access and complete deal details.";
    return { intents, value: { ...value, snapshotText } };
  },

  draftCall(ctx, reads) {
    return submit(ctx, reads, false);
  },

  /**
   * Every open deal assessed again, daily: on install (the watches see only later changes) and as time alone turns a
   * deal overdue or quiet.
   */
  riskSweep(_ctx, reads) {
    const open = (reads.deals as Deal[]).filter((d) => !d.isClosed && !d.isWon);
    return { intents: open.map((d): Intent => ({ op: "dirty", job: "risk", key: d.id })) };
  },
  /** The deal feed: a deal whose forecast fields changed is assessed again. */
  onDeals(ctx) {
    const keys = new Set((ctx.args.changes as RecordChange[]).map((c) => c.id));
    return { intents: [...keys].map((key): Intent => ({ op: "dirty", job: "risk", key })) };
  },
  /** The activity feed: the deals an activity is about are assessed again (no activity, contacts engaged). */
  onActivities(ctx) {
    const keys = new Set((ctx.args.changes as RecordChange[]).flatMap((c) => c.targets?.deals ?? []));
    return { intents: [...keys].map((key): Intent => ({ op: "dirty", job: "risk", key })) };
  },

  /**
   * The risk job: each deal's flags from its last 90 days (deals.changesBetween: the close dates it held, its amount and
   * category then and now) and its activities, with evidence built from those values only (engine risksOf). A flag that
   * fires opens its doc, or reopens a dismissed one whose evidence is new; a cleared open flag goes.
   */
  assess(ctx, reads) {
    const keys = ctx.args.keys as string[];
    const deals = new Map((reads.deals as Deal[]).map((d) => [d.id, d]));
    const changes = new Map((reads.changes as Array<DealChange & { categories?: string[] }>).map((c) => [c.id, c]));
    const acts = reads.acts as Array<{ dealId?: string | null; at?: number | null; personId?: string | null }>;
    const existing = reads.existing as ReadDoc[];
    const checked = new Set(((reads.checked ?? []) as ReadDoc[]).map((r) => r.key));
    const legacy = new Map(((reads.legacy ?? []) as ReadDoc[]).filter((r) => !checked.has(String(r.data.deal))).map((r) => [r.key, r.data]));
    const since = ctx.now - 90 * 86_400_000;
    const byKey: Record<string, Intent[]> = {};
    for (const id of keys) {
      const deal = deals.get(id);
      const out: Intent[] = (byKey[id] = []);
      const change = changes.get(id);
      const before = change?.before ?? deal ?? null, after = deal ?? null;
      const dates = change?.closeDates?.length ? change.closeDates : [after?.closeDate].filter((x): x is string => !!x);
      const history: Version[] = [
        ...(before ? [{ at: since, currency: change?.after?.currency === after?.currency ? before.currency : null, amount: before.amount ?? null, forecastCategory: before.forecastCategory ?? null, stage: before.stage ?? null, isClosed: before.isClosed, isWon: before.isWon, closeDate: dates[0] ?? before.closeDate ?? null }] : []),
        ...dates.slice(1).map((closeDate) => ({ at: since, closeDate })),
        // Intermediate amounts have no matching currency. Only categories can use intermediate samples.
        ...(change?.categories ?? []).map((forecastCategory) => ({ at: since, forecastCategory, isClosed: false, isWon: false })),
        ...(after ? [{ at: ctx.now, currency: after.currency, amount: after.amount ?? null, forecastCategory: after.forecastCategory ?? null, stage: after.stage ?? null, isClosed: after.isClosed, isWon: after.isWon, closeDate: after.closeDate ?? null }] : []),
      ];
      const fired = deal ? risksOf(deal, history, acts.filter((a) => a.dealId === id && typeof a.at === "number") as Array<{ at: number; personId?: string | null }>, DEFAULT_RISK_SETTINGS, ctx.now, moneyText) : [];
      const mine = existing.filter((r) => r.data.deal === id);
      // Import a dismissal only on the first reassessment. Later flags can clear and recur independently.
      if (deal && [...legacy.values()].some((r) => r.deal === id)) {
        out.push({ op: "put", collection: "checkedDeals", key: id, data: { deal: id }, expect: [{ collection: "checkedDeals", key: id, version: null }] });
      }
      for (const r of fired) {
        const key = `${id}|${r.rule}`, doc = mine.find((x) => x.key === key);
        const owner = deal?.ownerId ?? null;
        const data = { severity: r.severity, evidence: r.evidence, ...(owner ? { owner } : {}) };
        if (!doc) {
          const original = legacy.get(key);
          const dismissed = original?.status === "dismissed" && (r.rule === "amount_down" || original.evidence === r.evidence);
          const reason = dismissed && original.dismissReason != null ? { dismissReason: original.dismissReason } : {};
          out.push({ op: "put", collection: "activeRisks", key, data: { deal: id, rule: r.rule, ...data, ...reason, since: original?.since ?? ctx.now }, expect: [{ collection: "activeRisks", key, version: null }] });
          if (dismissed) out.push({ op: "transition", machine: "risk", name: "restore", key });
          // A new high risk tells the deal's owner, once: a reopened or a lower one waits for them on Inspect.
          if (!original && r.severity === "high" && owner) out.push({
            op: "notify", to: [owner], subject: "Forecast needs review", badge: "Forecast",
            message: "Open Inspect to review the risks you can see.", link: "inspect",
          });
        }
        else if (doc.data.evidence !== r.evidence || (doc.data.owner ?? null) !== owner) {
          // The risk follows its deal's owner, who reads and dismisses it, whether or not its evidence moved.
          // A patch names no key field (deal, rule): the kernel refuses one that does, even unchanged.
          out.push({ op: "patch", collection: "activeRisks", key, data, ...(owner ? {} : { unset: ["owner"] }), expect: [{ collection: "activeRisks", key, version: doc.version }] });
          if (doc.data.status === "dismissed" && doc.data.evidence !== r.evidence) out.push({ op: "transition", machine: "risk", name: "reopen", key });
        }
      }
      for (const doc of mine) if (doc.data.status === "open" && !fired.some((r) => `${id}|${r.rule}` === doc.key)) out.push({ op: "delete", collection: "activeRisks", key: doc.key, expect: [{ collection: "activeRisks", key: doc.key, version: doc.version }] });
    }
    return { byKey };
  },

  /**
   * Inspect: the period's deals with what changed over the window highlighted (amount down, close date pushed and
   * every date it held, category moved) and their open risks.
   */
  inspect(ctx, reads) {
    const period = reads.period as ReadDoc | null;
    if (!period) return { value: { rows: [], period: null } };
    const changes = new Map((reads.changes as DealChange[]).map((c) => [c.id, c]));
    const risks = new Map<string, string[]>();
    for (const r of reads.risks as ReadDoc[]) if (r.data.status === "open") risks.set(String(r.data.deal), [...(risks.get(String(r.data.deal)) ?? []), String(r.data.evidence)]);
    const rows = (reads.deals as Array<Deal & { companyName?: string | null }>).filter((d) => d.isClosed === false && "closeDate" in d).map((d) => {
      const c = changes.get(d.id), b = c?.before ?? null;
      const price = nativePrice(d);
      const old = b && amountIn(b, price.currency);
      const amountBefore = c?.after?.currency === price.currency && old !== null && price.amount !== null && old !== price.amount ? old : null;
      const previous = currencyOf(b?.currency);
      const unitChanged = previous && price.currency && previous !== price.currency;
      const dates = c?.closeDates ?? [];
      // Pushed against where it stood at the window's start, or, for a deal made since, the first close date it held.
      const first = b?.closeDate ?? dates[0] ?? null;
      const pushed = !!(first && d.closeDate && d.closeDate > first);
      const from = b && hasStanding(b) ? standingOf(b) : null, to = hasStanding(d) ? standingOf(d) : null;
      const flags = risks.get(d.id) ?? [];
      return {
        id: d.id, name: d.name ?? "", ownerId: d.ownerId ?? null, companyName: d.companyName ?? null, ...price, closeDate: d.closeDate ?? null, stage: d.stage ?? null,
        category: to ? categoryLabel[to] : "Unavailable", amountBefore, amountDown: amountBefore !== null && price.amount !== null && price.amount < amountBefore,
        amountWas: unitChanged ? `Currency changed from ${previous} to ${price.currency}` : amountBefore === null ? "" : `Was ${moneyText(price.currency, amountBefore)}`,
        pushed, datesHeld: dates.length > 1 ? `Close date moved ${dates.join(" → ")}` : "",
        categoryMove: from && to && from !== to ? `${categoryLabel[from]} → ${categoryLabel[to]}` : "", moved: !!(from && to && from !== to),
        risks: flags.join(" · "), riskCount: flags.length, atRisk: flags.length > 0, mine: d.ownerId === ctx.caller.userId,
      };
    });
    return { value: { period: calendar(period), days: ctx.args.days ?? 7, rows } };
  },

  /**
   * What moved in the quarter's amount between two dates (engine moves: start + the steps = end, checked), the category
   * moves, and where the deals of Commit and of Best case went (engine flow).
   */
  moved(ctx, reads) {
    const period = reads.period as ReadDoc | null;
    if (!period) return { value: { period: null, steps: [], categoryMoves: [], flows: [] } };
    const p = { start: String(period.data.start), end: String(period.data.end) };
    const source = reads.changes as DealChange[];
    const blocked = source.some(({ before, after }) => (before && !("closeDate" in before)) || (after && !("closeDate" in after)));
    const changes = blocked ? [] : source;
    const names = new Map(changes.map((c) => [c.id, (c.after ?? c.before)?.name ?? c.id]));
    const m = moves(changes, p, unitOf(ctx));
    const STEP: Record<string, string> = { new: "New", moved_in: "Moved in", increased: "Increased", decreased: "Decreased", slipped: "Slipped", moved_out: "Pulled out of the quarter", lost: "Lost" };
    const steps = Object.entries(m.buckets).filter(([, b]) => b.deals.length).map(([k, b]) => ({ step: STEP[k], amount: b.amount, deals: b.deals.length, names: b.deals.map((d) => names.get(d.id)).join(", ") }));
    const END: Record<string, string> = { won: "Won", upgraded: "Upgraded", downgraded: "Downgraded", idle: "Unchanged", slipped: "Slipped", lost: "Lost" };
    const flows = (["commit", "best_case"] as const).flatMap((from) => {
      const f = flow(m, from);
      return [
        ...Object.entries(f.ends).filter(([, e]) => e.deals.length).map(([k, e]) => ({ from: categoryLabel[from], to: END[k], amount: e.amount, deals: e.deals.length, names: e.deals.map((id) => names.get(id)).join(", ") })),
        ...(f.into.length ? [{ from: categoryLabel[from], to: "Came in", amount: f.into.reduce((n, x) => addMoney(n, x.amount), 0), deals: f.into.length, names: f.into.map((x) => names.get(x.id)).join(", ") }] : []),
      ];
    });
    const available = !!m.currency && m.compared.length > 0;
    const value = (amount: number) => available ? amount : null;
    return { value: {
      period: calendar(period), currency: m.currency, excludedCount: m.excludedCount, excludedCurrencies: m.excludedCurrencies,
      scope: blocked ? "Movement needs visible close dates." : m.scope, excluded: m.excluded.map((x) => ({ ...x, deal: names.get(x.id) })), available,
      start: value(m.start), end: value(m.end), won: value(m.won.amount),
      newAmount: value(addMoney(m.buckets.new.amount, m.buckets.moved_in.amount)), up: value(m.buckets.increased.amount), down: value(m.buckets.decreased.amount),
      slipped: value(addMoney(m.buckets.slipped.amount, m.buckets.moved_out.amount)), lost: value(m.buckets.lost.amount),
      // The waterfall's money mode always prints dollars. Its number mode takes major units.
      startUnits: value(m.start / 100), endUnits: value(m.end / 100), steps: steps.map((step) => ({ ...step, units: step.amount / 100 })),
      categoryMoves: m.categoryMoves.map((c) => ({ ...c, deal: names.get(c.id), from: categoryLabel[c.from], to: categoryLabel[c.to] })),
      flows,
    } };
  },

  /**
   * Close a period: each member's call at its accuracy week (the Nth week anyone submitted in it, `settings.accuracyWeek`,
   * 4 by default) against what their part of the tree actually won (engine accuracyOf), and the period's final won.
   * Run once the quarter is over; a closed period's calls stay as they were.
   */
  closePeriod(ctx, reads) {
    const period = reads.period as ReadDoc | null;
    if (!period) throw new Error("Pick the period to close.");
    if (period.key === "current") throw new Error("Close a quarter by its own name, not the current one.");
    if (period.data.status === "closed") throw new Error(`${String(period.data.label)} is already closed.`);
    // Only a quarter that's over: its calls and its wins are final, and a close can't be done again.
    if (String(period.data.end) >= today(ctx)) throw new Error(`${String(period.data.label)} isn't over until ${String(period.data.end)}. Close it after that.`);
    const weekN = Math.max(1, Number((reads.settings as ReadDoc | null)?.data.accuracyWeek ?? 4));
    const users = reads.users as Array<Member & { isActive?: boolean }>;
    const parent = tree(users, (reads.teams as Team[]) ?? []);
    const currency = requiredCurrency(ctx);
    const numbers = systemNumbers(reads.deals as Deal[], users.map((u) => u.id), currency);
    const rows = rollup(parent, numbers, [], [], new Map());
    // The original calls still establish which week to score while the manual copies are being restored.
    const saved = reads.subs as ReadDoc[];
    const entries = new Map([...((reads.originals ?? []) as ReadDoc[]), ...saved].map((x) => [x.key, x]));
    const subs = [...entries.values()].filter((x) => x.data.status === "submitted");
    const weeks = [...new Set(subs.map((x) => String(x.data.week)))].sort();
    const week = weeks[Math.min(weekN, weeks.length) - 1] ?? null;
    const intents: Intent[] = [];
    const existing = new Map((reads.existing as ReadDoc[]).map((d) => [d.key, d]));
    for (const sub of subs.filter((x) => x.data.week === week)) {
      const member = String(sub.data.member), row = rows.get(member);
      if (!row) continue; // A former member's original call stays in the archive.
      if (!reads.access) throw new Error("Forecast is setting up saved results. Close this quarter after setup finishes.");
      const actual = row.won;
      const call = sameUnit(sub, currency) ? Number(sub.data.call) : null;
      const comparison = call !== null && actual !== null && row.wonComplete ? accuracyOf(call, actual) : null;
      const note = row.wonExcluded ? `${excludedWins(row.wonExcluded)}. Accuracy unavailable.`
        : !row.wonComplete ? "Win amounts unavailable"
        : call === null ? "Call currency unverified or different" : "";
      const key = `${period.data.period}|${member}`;
      intents.push(snapshot("accuracy", key, {
        period: period.data.period, member, week, currency, call, callText: moneyText(currencyOf(sub.data.currency), sub.data.call),
        actual, error: comparison?.error ?? null, accuracy: comparison?.accuracy ?? null, excludedCount: row.wonExcluded, exclusions: note,
      }, existing.get(key)?.version ?? null));
    }
    // Top-level managers each include unassigned wins. The workspace counts them once.
    const all = numbersOf([...numbers.values()].reduce(merge, totals(currency)));
    const finalWon = all.won, wonExcluded = all.wonExcluded;
    const finalWonText = `${moneyText(currency, finalWon)}${wonExcluded ? ` · ${excludedWins(wonExcluded)}` : ""}`;
    const members = intents.length;
    intents.push({ op: "put", collection: "periodResults", key: period.key, data: {
      period: period.key, currency, ...(finalWon === null ? {} : { finalWon }), wonExcluded, finalWonText,
    }, expect: [{ collection: "periodResults", key: period.key, version: null }] });
    // Check existing calls and new arrivals before any writes, so a stale close gets the normal retry message.
    intents.unshift({
      op: "patch", collection: "periods", key: period.key, data: { status: "closed", closedAt: ctx.now },
      expect: [
        { collection: "periods", key: period.key, version: period.version },
        ...saved.map(({ key, version }) => ({ collection: "memberCalls", key, version })),
      ],
      require: {
        count: { view: "submissions.forPeriod", args: { period: { doc: "period" } } },
        atLeast: saved.length, atMost: saved.length,
      },
    });
    return { intents, value: { label: period.data.label, members, week, finalWon, currency, wonExcluded, finalWonText } };
  },

  /** The deal page's Forecast panel (P6): the deal's forecast category, close date and next step; its risks are a view. */
  dealPanel(_ctx, reads) {
    const deal = (reads.deal as Deal[])[0];
    if (!deal) return { value: { category: null } };
    return { value: { category: hasStanding(deal) ? categoryLabel[standingOf(deal)] : "Unavailable", closeDate: deal.closeDate ?? null, nextStep: deal.nextStep ?? null } };
  },

  /**
   * The weekly freeze (daily, a schedule): each member's numbers and call this week, as they stand now, kept per
   * week so history, trend and accuracy never read the past again. On the cadence day it also tells everyone whose
   * call is due.
   */
  freezeWeek(ctx, reads) {
    const period = reads.period as ReadDoc | null;
    if (!period) return { intents: [] };
    requiredCurrency(ctx);
    const { settings, week, users, rows, submitted } = weekOfPeriod(ctx, reads, period);
    const existing = new Map((reads.existing as ReadDoc[]).map((d) => [d.key, d]));
    const asOf = today(ctx);
    const intents: Intent[] = [openHistory(ctx.now)];
    for (const row of rows.values()) {
      const key = `${period.data.period}|${week}|${row.member}`;
      intents.push(snapshot("week", key, {
        period: period.data.period, week, member: row.member, top: !row.parent, asOf, ...frozen(row),
        target: row.target, call: row.adjustedCall,
      }, existing.get(key)?.version ?? null));
    }
    const iso = ((new Date(ctx.now).getUTCDay() + 6) % 7) + 1;
    const due = iso === settings.cadenceDay ? users.filter((u) => u.isActive !== false && !submitted.has(u.id)).map((u) => u.id) : [];
    for (let i = 0; i < due.length; i += 50) intents.push({ op: "notify", to: due.slice(i, i + 50), subject: "Your forecast call is due", badge: "Forecast", message: `Submit your call for the week of ${week}.`, link: "mine" } as Intent);
    return { intents, value: { week, members: rows.size } };
  },

  /**
   * The deals behind a member's numbers in the period, as the Team page counts them: theirs and their tree's, plus the
   * deals no member owns for a top-level member. Total (won and commit), closed won and open, by category.
   */
  memberDeals(ctx, reads) {
    const period = reads.period as ReadDoc | null;
    const member = String(ctx.args.member);
    if (!period) return { value: { deals: [] } };
    const users = reads.users as Member[];
    const parent = tree(users, (reads.teams as Team[]) ?? []);
    const names = new Map(users.map((u) => [u.id, u.name ?? u.id]));
    const under = (m: string) => { for (let p: string | null | undefined = m; p; p = parent.get(p)) if (p === member) return true; return false; };
    const top = parent.get(member) === null;
    const source = reads.deals as Array<Deal & { companyName?: string | null }>;
    const blocked = source.some((d) => !("ownerId" in d) || !("closeDate" in d));
    const deals = blocked ? [] : source.filter((d) => d.ownerId && names.has(d.ownerId) ? under(d.ownerId) : top);
    const grouped = liveNumbers(ctx, reads, deals, users.map((u) => u.id), true);
    const total = [...grouped.values()].reduce(merge, totals(unitOf(ctx)));
    if (blocked) total.incomplete = "fields";
    const n = numbersOf(total);
    const rows = deals.map((d) => ({
      ...detail(d), companyName: d.companyName ?? null, owner: d.ownerId && names.has(d.ownerId) ? names.get(d.ownerId)! : "No Canon owner",
    }));
    return { value: { period: calendar(period), deals: rows, ...n, total: n.commit } };
  },

  /** A deal's insights: its activity, newest first, how many people it has reached, and when it was last touched. */
  insights(ctx, reads) {
    const deal = (reads.deal as Deal[])[0];
    if (!deal) return { value: { deal: null, activities: [], team: [] } };
    const acts = (reads.acts as Array<{ id: string; kind?: string; at?: number | null; subject?: string | null; outcome?: string | null; personId?: string | null }>).filter((a) => typeof a.at === "number").sort((a, b) => b.at! - a.at!);
    const last = acts[0]?.at ?? null;
    return { value: {
      deal: { name: deal.name ?? "", ...nativePrice(deal), closeDate: deal.closeDate ?? null, category: hasStanding(deal) ? categoryLabel[standingOf(deal)] : "Unavailable", nextStep: deal.nextStep ?? null },
      lastAt: last, daysSince: last === null ? null : Math.floor((ctx.now - last) / 86_400_000), count: acts.length,
      people: new Set(acts.map((a) => a.personId).filter(Boolean)).size,
      // The people on the deal (deals.people, 1.6.0), each with their role and when activity last named them.
      ...onDeal(reads.team as Array<{ id: string; name?: string | null; title?: string | null; role?: string | null }>, acts),
      activities: acts.map((a) => ({ id: a.id, at: a.at, kind: a.kind ?? "", subject: a.subject ?? null, outcome: a.outcome ?? null })),
    } };
  },
};

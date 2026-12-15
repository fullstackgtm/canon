import type { CallFunctions, Intent, ReadDoc } from "../../kernel/calls.ts";
import { currencyOf, moneyText, type numbersOf } from "./money.ts";

/** Only system jobs create this unowned parent. Narrowed CRM access resolves to "own", so no child is readable. */
export const openHistory = (now: number): Intent => ({
  op: "put", collection: "snapshotAccess", key: "workspace", data: { since: now }, ifAbsent: true,
});

export function snapshot(kind: "call" | "week" | "accuracy", key: string, data: Record<string, unknown>, version?: number | null): Intent {
  return {
    op: "put", collection: "snapshots", parentKey: "workspace", key, data: { ...data, kind },
    ...(version === undefined ? {} : { expect: [{ collection: "snapshots", key, version }] }),
  };
}

export function frozen(n: ReturnType<typeof numbersOf>) {
  const { currency, won, commit, bestCase, pipeline, openCount, excludedCount, excludedCurrencies, unavailableCount, exclusions } = n;
  return { currency, won, commit, bestCase, pipeline, openCount, excludedCount, excludedCurrencies, unavailableCount, exclusions };
}

function labelled(data: Record<string, unknown>, keys: string[]) {
  const currency = currencyOf(data.currency);
  return Object.fromEntries(keys.map((k) => [`${k}Text`, moneyText(currency, data[k])]));
}

/** Show old adjustments in their original order. They have no unit and are never a substitute for a new adjustment. */
export function adjustmentHistory(reads: Record<string, unknown>) {
  return [...(reads.adjs as ReadDoc[]), ...((reads.legacyAdjs ?? []) as ReadDoc[])].sort((a, b) => b.createdAt - a.createdAt);
}

export const historyCalls: CallFunctions = {
  /** Leave retired member and deal references in their original collections. Only the calendar needs editing. */
  archiveCalls(ctx, reads) {
    const intents: Intent[] = [openHistory(ctx.now)];
    for (const { key, version, data } of reads.periods as ReadDoc[]) {
      if (typeof data.finalWon !== "number") continue;
      intents.push({
        op: "put", collection: "periodResults", key, data: { period: key, original: data, sourceVersion: version, archivedAt: ctx.now },
        expect: [{ collection: "periodResults", key, version: null }],
      }, {
        op: "patch", collection: "periods", key, data: {}, unset: ["finalWon"],
        expect: [{ collection: "periods", key, version }],
      });
    }
    for (const user of reads.users as Array<{ id: string }>) intents.push({ op: "dirty", job: "restore", key: user.id });
    return { byKey: { [String(ctx.args.scope)]: intents } };
  },

  /** The originals stay private. Copy only manual fields, by member, without overwriting a newer submission. */
  restoreCalls(ctx, reads) {
    const member = String(ctx.args.member);
    const saved = new Set((reads.saved as ReadDoc[]).map((s) => s.key));
    const pending = (reads.previous as ReadDoc[]).filter((s) => !saved.has(s.key));
    const intents: Intent[] = [];
    for (const { key, data } of pending.slice(0, 100)) {
      const { period, week, call, upside, note, submittedAt, status } = data;
      intents.push({
        op: "put", collection: "memberCalls", key,
        data: { period, week, member, call, ...(upside != null ? { upside } : {}), ...(note != null ? { note } : {}), ...(submittedAt != null ? { submittedAt } : {}) },
        expect: [{ collection: "memberCalls", key, version: null }],
      });
      if (status === "submitted") intents.push({ op: "transition", machine: "submission", name: "restore", key });
    }
    if (pending.length > 100) intents.push({ op: "dirty", job: "restore", key: member });
    return { byKey: { [member]: intents } };
  },

  quarterList(_ctx, reads) {
    const results = new Map((reads.results as ReadDoc[]).map(({ key, data }) => [key, data]));
    const rows = (reads.periods as ReadDoc[]).map(({ data }) => {
      const { period, label, start, end, status } = data;
      const result = results.get(String(period));
      const finalWonText = result?.finalWonText ?? (status === "closed" ? "Archived · currency unverified" : "");
      return { period, label, start, end, status, finalWonText };
    });
    return { value: { rows } };
  },

  history(ctx, reads) {
    const currency = currencyOf(ctx.workspace?.currency);
    const atSubmit = new Map((reads.atSubmit as ReadDoc[]).map((s) => [s.key, s.data]));
    const submissions = (reads.subs as ReadDoc[]).map(({ key, data }) => {
      const { period, week, member, note, status, call, upside, submittedAt } = data;
      const then = atSubmit.get(`call|${key}`);
      // A restricted resubmission can replace the manual call but cannot touch a previous protected snapshot.
      const system = data.hasSnapshot && then && submittedAt === then.submittedAt ? then : null;
      const manualOnly = reads.access && member === ctx.caller.userId && data.hasSnapshot === false;
      return {
        period, week, member, note, status, call, upside, currency: currencyOf(data.currency), ...labelled(data, ["call", "upside"]),
        system, ...(system ? labelled(system, ["commit", "bestCase"]) : {}),
        exclusions: system?.exclusions ?? (manualOnly ? "No deal snapshot saved with this call" : "Snapshot unavailable"),
      };
    });
    const weeks = (reads.weeks as ReadDoc[]).map(({ data }) => ({
      ...data, ...labelled(data, ["call", "won", "commit", "bestCase", "pipeline", "target"]),
    }));
    // A cadence week can span two quarters. A chart sums entries with the same x label.
    const trend = (reads.weeks as ReadDoc[]).flatMap(({ data }) =>
      currency && data.currency === currency && typeof data.commit === "number" && !data.excludedCount
        ? [{ week: `${data.week} · ${data.period}`, commit: data.commit / 100 }] : []);
    const adjustments = adjustmentHistory(reads).map(({ data, createdAt }) => ({ ...data, createdAt, ...labelled(data, ["from", "to"]) }));
    return { value: { submissions, weeks, adjustments, trend, currency, showTrend: trend.length > 0, canReadSnapshots: !!reads.access } };
  },

  accuracyHistory(_ctx, reads) {
    return { value: {
      canReadSnapshots: !!reads.access,
      rows: (reads.accuracy as ReadDoc[]).map(({ data }) => ({ ...data, ...labelled(data, ["actual", "error"]) })),
    } };
  },
};

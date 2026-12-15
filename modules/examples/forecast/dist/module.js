var MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
var DAY = 864e5;
var ms = (day) => Date.parse(`${day}T00:00:00Z`);
var iso = (t) => new Date(t).toISOString().slice(0, 10);
var SPAN = { month: 1, quarter: 3, year: 12 };
var monthIndex = (day) => {
  const [y, m] = day.split("-").map(Number);
  return y * 12 + m - 1;
};
var firstMonth = (fy, fyStart) => (fy - (fyStart > 1 ? 1 : 0)) * 12 + fyStart - 1;
var fiscalYearOf = (month, fyStart) => Math.floor((month - fyStart + 1) / 12) + (fyStart > 1 ? 1 : 0);
var fiscalYearName = (fy, fyStart = 1) => fyStart === 1 ? String(fy) : `FY${String(fy).slice(-2)}`;
function periodFrom(first, grain, fyStart) {
  const fy = fiscalYearOf(first, fyStart);
  const q = Math.floor((first - firstMonth(fy, fyStart)) / 3) + 1;
  const y = Math.floor(first / 12);
  const m = first % 12;
  const label = grain === "month" ? `${MONTHS[m]} ${y}` : grain === "quarter" ? `Q${q} ${fiscalYearName(fy, fyStart)}` : fiscalYearName(fy, fyStart);
  const key = grain === "month" ? `${y}-${String(m + 1).padStart(2, "0")}` : grain === "quarter" ? `${fy}-Q${q}` : String(fy);
  const start = Date.UTC(y, m, 1);
  return { key, label, start: iso(start), days: Math.round((Date.UTC(y, m + SPAN[grain], 1) - start) / DAY) };
}
function periodOf(day, grain, fyStart = 1) {
  const offset = grain === "month" ? 0 : fyStart - 1;
  return periodFrom(Math.floor((monthIndex(day) - offset) / SPAN[grain]) * SPAN[grain] + offset, grain, fyStart);
}
function shiftPeriod(p, grain, n, fyStart = 1) {
  return periodFrom(monthIndex(p.start) + n * SPAN[grain], grain, fyStart);
}
var lastDay = (p) => iso(ms(p.start) + (p.days - 1) * DAY);

function currencyOf(value) {
  return typeof value === "string" && /^[A-Z]{3}$/.test(value) ? value : null;
}
function amountIn(price, currency) {
  return currency && price.currency === currency && Number.isSafeInteger(price.amount) ? price.amount : null;
}
function addMoney(a, b) {
  const sum = a + b;
  if (!Number.isSafeInteger(sum)) throw new Error("This forecast is too large to total exactly.");
  return sum;
}
function moneyText(currency, minor) {
  if (typeof minor !== "number" || !Number.isSafeInteger(minor)) return "—";
  const units = Math.floor(Math.abs(minor) / 100).toLocaleString("en-US");
  const value = `${minor < 0 ? "−" : ""}${units}.${String(Math.abs(minor) % 100).padStart(2, "0")}`;
  return currency ? `${currency} ${value}` : `${value} (currency unverified)`;
}
function nativePrice(price) {
  const currency = currencyOf(price.currency);
  const amount = amountIn(price, currency);
  return { currency, amount, amountText: amount === null ? "Unavailable" : moneyText(currency, amount) };
}
function subtotal() {
  return { sum: 0, included: 0, excluded: 0 };
}
function countAmount(total, amount) {
  if (amount === null) total.excluded++;
  else {
    total.sum = addMoney(total.sum, amount);
    total.included++;
  }
}
function sumOf(total) {
  return total.excluded && !total.included ? null : total.sum;
}
function scopeOf(currency) {
  return { currency, excludedCurrencies: {}, unavailableCount: 0 };
}
function exclude(scope, price) {
  const unit = currencyOf(price.currency);
  if (unit && unit !== scope.currency && amountIn(price, unit) !== null) {
    scope.excludedCurrencies[unit] = (scope.excludedCurrencies[unit] ?? 0) + 1;
  } else scope.unavailableCount++;
}
function describe({ currency, excludedCurrencies, unavailableCount }) {
  const other = Object.entries(excludedCurrencies).sort(([a], [b]) => a.localeCompare(b));
  const excludedCount = other.reduce((n, [, count]) => n + count, unavailableCount);
  const reasons = other.map(([unit, count]) => `${count} ${unit}`);
  if (unavailableCount) reasons.push(`${unavailableCount} without a visible amount and currency`);
  const exclusions = excludedCount ? `${excludedCount} excluded (${reasons.join(", ")}).` : "";
  const scope = currency ? [`${currency} only, from deals you can see.`, exclusions, "No currency conversion."].filter(Boolean).join(" ") : "Workspace currency unavailable. Totals withheld.";
  return { currency, excludedCount, excludedCurrencies, unavailableCount, exclusions, scope };
}
function totals(currency) {
  return {
    ...scopeOf(currency),
    won: subtotal(),
    commit: subtotal(),
    bestCase: subtotal(),
    pipeline: subtotal(),
    open: subtotal(),
    openCount: 0,
    incomplete: null
  };
}
function merge(a, b) {
  if (a.currency !== b.currency) throw new Error("Forecast currencies differ.");
  const result = totals(a.currency);
  for (const key of ["won", "commit", "bestCase", "pipeline", "open"]) {
    result[key] = {
      sum: addMoney(a[key].sum, b[key].sum),
      included: a[key].included + b[key].included,
      excluded: a[key].excluded + b[key].excluded
    };
  }
  result.openCount = a.openCount + b.openCount;
  result.incomplete = a.incomplete || b.incomplete;
  result.unavailableCount = a.unavailableCount + b.unavailableCount;
  result.excludedCurrencies = { ...a.excludedCurrencies };
  for (const [unit, count] of Object.entries(b.excludedCurrencies)) {
    result.excludedCurrencies[unit] = (result.excludedCurrencies[unit] ?? 0) + count;
  }
  return result;
}
function numbersOf(t) {
  const value = (bucket) => t.incomplete || !t.currency ? null : sumOf(bucket);
  const summary = describe(t);
  if (t.incomplete) summary.scope = "Totals unavailable. Forecast needs visible owners, dates and categories for the deals in this period.";
  if (t.incomplete === "empty") summary.scope = "No visible deals in this period. Totals unavailable.";
  return {
    ...summary,
    won: value(t.won),
    commit: value(t.commit),
    bestCase: value(t.bestCase),
    pipeline: value(t.pipeline),
    open: value(t.open),
    openCount: t.incomplete ? null : t.openCount,
    wonComplete: !t.incomplete && !!t.currency && !t.won.excluded,
    commitComplete: !t.incomplete && !!t.currency && !t.commit.excluded,
    wonExcluded: t.won.excluded
  };
}

function categoryOf(d) {
  if (d.isWon || d.forecastCategory === "closed_won") return "won";
  if (d.isClosed || d.forecastCategory === "closed_lost" || d.forecastCategory === "omit") return "omit";
  if (d.forecastCategory === "commit" || d.forecastCategory === "best_case") return d.forecastCategory;
  return "pipeline";
}
var standingOf = (d) => d.isClosed && !d.isWon && d.forecastCategory !== "closed_won" ? "lost" : categoryOf(d);
var RANK = { lost: -1, omit: 0, pipeline: 1, best_case: 2, commit: 3, won: 4 };
var hasStanding = (d) => typeof d.isWon === "boolean" && typeof d.isClosed === "boolean" && "forecastCategory" in d;
function systemNumbers(deals, members, currency, includeOmittedOpen = false) {
  const out = new Map(members.map((m) => [m, totals(currency)]));
  for (const d of deals) {
    if (!("ownerId" in d) || !("closeDate" in d) || !hasStanding(d)) {
      for (const t2 of out.values()) t2.incomplete = "fields";
      break;
    }
    const owner = d.ownerId && out.has(d.ownerId) ? d.ownerId : null;
    const c = categoryOf(d), open = !d.isClosed && !d.isWon;
    if (c === "omit" && !(includeOmittedOpen && open)) continue;
    const t = out.get(owner) ?? totals(currency);
    const amount = amountIn(d, currency);
    if (amount === null) exclude(t, d);
    if (c === "won") countAmount(t.won, amount);
    if (c === "won" || c === "commit") countAmount(t.commit, amount);
    if (c !== "pipeline" && c !== "omit") countAmount(t.bestCase, amount);
    if (c === "pipeline") countAmount(t.pipeline, amount);
    if (open) {
      t.openCount++;
      countAmount(t.open, amount);
    }
    out.set(owner, t);
  }
  return out;
}
function tree(members, teams) {
  const ids = new Set(members.map((m) => m.id));
  const parent = /* @__PURE__ */ new Map();
  for (const m of members) {
    let p = m.managerId && ids.has(m.managerId) ? m.managerId : null;
    if (!p) p = teams.find((t) => t.memberIds.includes(m.id) && t.managerId && t.managerId !== m.id && ids.has(t.managerId))?.managerId ?? null;
    parent.set(m.id, p);
  }
  for (const m of members) {
    const seen = [];
    for (let at = m.id; at; at = parent.get(at) ?? null) {
      if (seen.includes(at)) {
        const names = seen.slice(seen.indexOf(at)).map((id) => members.find((x) => x.id === id)?.name ?? id);
        throw new Error(`The manager chain loops: ${names.join(" → ")} → ${names[0]}. Fix it in Settings > Team.`);
      }
      seen.push(at);
    }
  }
  return parent;
}
function adjustmentOf(adjs, by, member, field) {
  if (!by) return null;
  const mine = adjs.filter((a) => a.by === by && a.member === member && a.field === field);
  return mine.length ? mine.reduce((a, b) => (b.at ?? 0) >= (a.at ?? 0) ? b : a) : null;
}
function rollup(parent, numbers, submissions, adjustments, targets) {
  const children = /* @__PURE__ */ new Map();
  for (const [m, p] of parent) if (p) children.set(p, [...children.get(p) ?? [], m]);
  const callOf = new Map(submissions.map((s) => [s.member, s.call]));
  const out = /* @__PURE__ */ new Map();
  const subtotals = /* @__PURE__ */ new Map();
  const visit = (m) => {
    const done = out.get(m);
    if (done) return done;
    const kids = (children.get(m) ?? []).map(visit);
    const own = numbers.get(m);
    const unassigned = !parent.get(m) && numbers.get(null);
    const total = kids.reduce((a, k) => merge(a, subtotals.get(k.member)), unassigned ? merge(own, unassigned) : own);
    subtotals.set(m, total);
    const sum = numbersOf(total);
    const target = kids.reduce((n, k) => addMoney(n, k.target), targets.get(m) ?? 0);
    const call = callOf.has(m) ? callOf.get(m) : null;
    const adj = adjustmentOf(adjustments, parent.get(m) ?? null, m, "call");
    const reportsCall = kids.reduce((n, k) => addMoney(n, k.adjustedCall ?? 0), 0);
    const reportsCallUnadjusted = kids.reduce((n, k) => addMoney(n, k.call ?? 0), 0);
    const row = {
      ...sum,
      member: m,
      parent: parent.get(m) ?? null,
      target,
      call,
      adjustedCall: adj ? adj.to : call,
      adjusted: adj !== null,
      reportsCall,
      reportsCallUnadjusted,
      gap: sum.wonComplete && sum.won !== null ? addMoney(target, -sum.won) : null,
      coverage: call !== null && target > 0 ? call / target : null,
      commitShare: call && sum.commitComplete && sum.commit !== null ? sum.commit / call : null
    };
    out.set(m, row);
    return row;
  };
  for (const m of parent.keys()) visit(m);
  return out;
}
var inPeriod = (d, p) => !!d && !!d.closeDate && d.closeDate >= p.start && d.closeDate <= p.end;
var counts = (d, p) => inPeriod(d, p) && standingOf(d) !== "lost" && standingOf(d) !== "omit";
function moves(changes, period, currency) {
  const buckets = Object.fromEntries(["new", "moved_in", "increased", "decreased", "slipped", "moved_out", "lost"].map((b) => [b, { amount: 0, deals: [] }]));
  const won = { amount: 0, deals: [] };
  const put = (b, id, amount) => {
    b.amount = addMoney(b.amount, amount);
    b.deals.push({ id, amount });
  };
  const categoryMoves = [];
  const pulledIn = [];
  const compared = [];
  const excluded = [];
  const scope = scopeOf(currency);
  let start = 0, end = 0;
  for (const change of changes) {
    const { id, before, after } = change;
    const unknown = [before, after].some((d) => d && (!hasStanding(d) || !("closeDate" in d)));
    if (!unknown && before && after && (inPeriod(before, period) || inPeriod(after, period))) {
      const from = standingOf(before), to = standingOf(after);
      if (from !== to) categoryMoves.push({ id, from, to, ...nativePrice(to === "lost" ? before : after) });
    }
    const was = !unknown && counts(before, period) ? before : null;
    const is = !unknown && counts(after, period) ? after : null;
    const a0 = was && amountIn(was, currency), a1 = is && amountIn(is, currency);
    if (unknown || was && a0 === null || is && a1 === null) {
      exclude(scope, unknown ? {} : was && a0 === null ? was : is);
      excluded.push({ id, before: before ? nativePrice(before).amountText : "—", after: after ? nativePrice(after).amountText : "—" });
      continue;
    }
    if (a0 === null && a1 === null) continue;
    compared.push({ change, start: a0, end: a1 });
    if (a0 !== null) start = addMoney(start, a0);
    if (a1 !== null) end = addMoney(end, a1);
    if (a0 !== null && a1 !== null) {
      if (a1 !== a0) put(a1 > a0 ? buckets.increased : buckets.decreased, id, addMoney(a1, -a0));
      if (before.closeDate > after.closeDate) pulledIn.push({ id, from: before.closeDate, to: after.closeDate });
    } else if (a0 !== null) {
      if (after && (standingOf(after) === "lost" || inPeriod(after, period))) put(buckets.lost, id, -a0);
      else if (after?.closeDate && after.closeDate > period.end) put(buckets.slipped, id, -a0);
      else put(buckets.moved_out, id, -a0);
    } else if (a1 !== null) put(before ? buckets.moved_in : buckets.new, id, a1);
    if (before && after && a1 !== null && standingOf(after) === "won" && standingOf(before) !== "won") put(won, id, a1);
  }
  const steps = Object.values(buckets).reduce((n, b) => addMoney(n, b.amount), 0);
  if (addMoney(start, steps) !== end) throw new Error(`What moved doesn't add up: ${start} + ${steps} ≠ ${end}.`);
  return { ...describe(scope), period, compared, excluded, start, end, buckets, won, categoryMoves, pulledIn };
}
function flow({ compared, period }, from) {
  const ends = Object.fromEntries(["won", "upgraded", "downgraded", "idle", "slipped", "lost"].map((e) => [e, { amount: 0, deals: [] }]));
  const out = { from, start: { amount: 0, deals: 0 }, ends, into: [] };
  for (const { change: c, start, end: finish } of compared) {
    if (start !== null && categoryOf(c.before) === from) {
      out.start.amount = addMoney(out.start.amount, start);
      out.start.deals += 1;
      const to = c.after ? standingOf(c.after) : "lost";
      const end = to === "lost" ? "lost" : !inPeriod(c.after, period) ? "slipped" : to === "won" && from !== "won" ? "won" : RANK[to] > RANK[from] ? "upgraded" : RANK[to] < RANK[from] ? "downgraded" : "idle";
      ends[end].amount = addMoney(ends[end].amount, start);
      ends[end].deals.push(c.id);
    } else if (finish !== null && categoryOf(c.after) === from) {
      out.into.push({ id: c.id, from: c.before ? standingOf(c.before) : "new", amount: finish });
    }
  }
  return out;
}
var DEFAULT_RISK_SETTINGS = { noActivityDays: 14, stalledDays: {}, pushesFlag: 2, amountDropPct: 0.1, minContacts: 2 };
var DAY2 = 864e5;
var isoDay = (ms2) => new Date(ms2).toISOString().slice(0, 10);
function quotePrice(currency, amount) {
  return currency === "USD" && amount % 100 === 0 ? `${amount < 0 ? "−" : ""}$${(Math.abs(amount) / 100).toLocaleString("en-US")}` : moneyText(currency, amount);
}
function risksOf(deal, history, activities, settings, now, quote = quotePrice) {
  if (deal.isClosed || deal.isWon) return [];
  const out = [];
  const today2 = isoDay(now);
  const last = activities.reduce((m, a) => m === null || a.at > m ? a.at : m, null);
  if (last === null) out.push({ rule: "no_activity", severity: "medium", evidence: "No activity logged on this deal." });
  else if (now - last >= settings.noActivityDays * DAY2) out.push({ rule: "no_activity", severity: "medium", evidence: `No activity since ${isoDay(last)} (${Math.floor((now - last) / DAY2)} days)` });
  if (deal.closeDate && deal.closeDate < today2) out.push({ rule: "overdue", severity: "high", evidence: `Close date ${deal.closeDate} has passed` });
  const stalled = deal.stage ? settings.stalledDays[deal.stage] : void 0;
  if (stalled !== void 0 && history.length) {
    let since = history[history.length - 1].at;
    for (let i = history.length - 1; i > 0 && history[i - 1].stage === deal.stage; i--) since = history[i - 1].at;
    const days = Math.floor((now - since) / DAY2);
    if (days >= stalled) out.push({ rule: "stalled", severity: "medium", evidence: `In ${deal.stage} for ${days} days` });
  }
  const dates = history.map((v) => v.closeDate).filter((x) => !!x).filter((x, i, a) => i === 0 || a[i - 1] !== x);
  const pushes = dates.filter((x, i) => i > 0 && x > dates[i - 1]).length;
  if (pushes >= settings.pushesFlag) out.push({ rule: "pushed", severity: "high", evidence: `Close date moved ${dates.join(" → ")}` });
  const currency = currencyOf(deal.currency);
  const first = history[0] && amountIn(history[0], currency), current = amountIn(deal, currency);
  if (currency && first != null && current !== null && first > 0 && (first - current) / first >= settings.amountDropPct - 1e-12) {
    const drop = Math.round((first - current) / first * 100);
    out.push({ rule: "amount_down", severity: "medium", evidence: `Amount ${quote(currency, first)} → ${quote(currency, current)} (−${drop}%)` });
  }
  const cats = history.filter((v) => v.forecastCategory != null || v.isClosed !== void 0).map((v) => categoryOf({ id: deal.id, ...v }));
  const top = cats.reduce((m, c) => m === null || RANK[c] > RANK[m] ? c : m, null);
  const cur = categoryOf(deal);
  if (top && RANK[cur] < RANK[top]) out.push({ rule: "category_down", severity: "high", evidence: `Category moved down from ${top} to ${cur}` });
  const contacts = new Set(activities.map((a) => a.personId).filter(Boolean)).size;
  if (contacts < settings.minContacts) out.push({ rule: "single_threaded", severity: "medium", evidence: contacts ? "Only one contact engaged" : "No contacts engaged" });
  if ("nextStep" in deal && !deal.nextStep?.trim()) out.push({ rule: "no_next_step", severity: "low", evidence: "No next step" });
  return out;
}
function accuracyOf(call, actual) {
  const error = addMoney(call, -actual);
  return { call, actual, error, accuracy: actual > 0 ? 1 - Math.abs(error) / actual : null };
}

var openHistory = (now) => ({
  op: "put",
  collection: "snapshotAccess",
  key: "workspace",
  data: { since: now },
  ifAbsent: true
});
function snapshot(kind, key, data, version) {
  return {
    op: "put",
    collection: "snapshots",
    parentKey: "workspace",
    key,
    data: { ...data, kind },
    ...version === void 0 ? {} : { expect: [{ collection: "snapshots", key, version }] }
  };
}
function frozen(n) {
  const { currency, won, commit, bestCase, pipeline, openCount, excludedCount, excludedCurrencies, unavailableCount, exclusions } = n;
  return { currency, won, commit, bestCase, pipeline, openCount, excludedCount, excludedCurrencies, unavailableCount, exclusions };
}
function labelled(data, keys) {
  const currency = currencyOf(data.currency);
  return Object.fromEntries(keys.map((k) => [`${k}Text`, moneyText(currency, data[k])]));
}
function adjustmentHistory(reads) {
  return [...reads.adjs, ...reads.legacyAdjs ?? []].sort((a, b) => b.createdAt - a.createdAt);
}
var historyCalls = {
  /** Leave retired member and deal references in their original collections. Only the calendar needs editing. */
  archiveCalls(ctx, reads) {
    const intents = [openHistory(ctx.now)];
    for (const { key, version, data } of reads.periods) {
      if (typeof data.finalWon !== "number") continue;
      intents.push({
        op: "put",
        collection: "periodResults",
        key,
        data: { period: key, original: data, sourceVersion: version, archivedAt: ctx.now },
        expect: [{ collection: "periodResults", key, version: null }]
      }, {
        op: "patch",
        collection: "periods",
        key,
        data: {},
        unset: ["finalWon"],
        expect: [{ collection: "periods", key, version }]
      });
    }
    for (const user of reads.users) intents.push({ op: "dirty", job: "restore", key: user.id });
    return { byKey: { [String(ctx.args.scope)]: intents } };
  },
  /** The originals stay private. Copy only manual fields, by member, without overwriting a newer submission. */
  restoreCalls(ctx, reads) {
    const member = String(ctx.args.member);
    const saved = new Set(reads.saved.map((s) => s.key));
    const pending = reads.previous.filter((s) => !saved.has(s.key));
    const intents = [];
    for (const { key, data } of pending.slice(0, 100)) {
      const { period, week, call, upside, note, submittedAt, status } = data;
      intents.push({
        op: "put",
        collection: "memberCalls",
        key,
        data: { period, week, member, call, ...upside != null ? { upside } : {}, ...note != null ? { note } : {}, ...submittedAt != null ? { submittedAt } : {} },
        expect: [{ collection: "memberCalls", key, version: null }]
      });
      if (status === "submitted") intents.push({ op: "transition", machine: "submission", name: "restore", key });
    }
    if (pending.length > 100) intents.push({ op: "dirty", job: "restore", key: member });
    return { byKey: { [member]: intents } };
  },
  quarterList(_ctx, reads) {
    const results = new Map(reads.results.map(({ key, data }) => [key, data]));
    const rows = reads.periods.map(({ data }) => {
      const { period, label, start, end, status } = data;
      const result = results.get(String(period));
      const finalWonText = result?.finalWonText ?? (status === "closed" ? "Archived · currency unverified" : "");
      return { period, label, start, end, status, finalWonText };
    });
    return { value: { rows } };
  },
  history(ctx, reads) {
    const currency = currencyOf(ctx.workspace?.currency);
    const atSubmit = new Map(reads.atSubmit.map((s) => [s.key, s.data]));
    const submissions = reads.subs.map(({ key, data }) => {
      const { period, week, member, note, status, call, upside, submittedAt } = data;
      const then = atSubmit.get(`call|${key}`);
      const system = data.hasSnapshot && then && submittedAt === then.submittedAt ? then : null;
      const manualOnly = reads.access && member === ctx.caller.userId && data.hasSnapshot === false;
      return {
        period,
        week,
        member,
        note,
        status,
        call,
        upside,
        currency: currencyOf(data.currency),
        ...labelled(data, ["call", "upside"]),
        system,
        ...system ? labelled(system, ["commit", "bestCase"]) : {},
        exclusions: system?.exclusions ?? (manualOnly ? "No deal snapshot saved with this call" : "Snapshot unavailable")
      };
    });
    const weeks = reads.weeks.map(({ data }) => ({
      ...data,
      ...labelled(data, ["call", "won", "commit", "bestCase", "pipeline", "target"])
    }));
    const trend = reads.weeks.flatMap(({ data }) => currency && data.currency === currency && typeof data.commit === "number" && !data.excludedCount ? [{ week: `${data.week} · ${data.period}`, commit: data.commit / 100 }] : []);
    const adjustments = adjustmentHistory(reads).map(({ data, createdAt }) => ({ ...data, createdAt, ...labelled(data, ["from", "to"]) }));
    return { value: { submissions, weeks, adjustments, trend, currency, showTrend: trend.length > 0, canReadSnapshots: !!reads.access } };
  },
  accuracyHistory(_ctx, reads) {
    return { value: {
      canReadSnapshots: !!reads.access,
      rows: reads.accuracy.map(({ data }) => ({ ...data, ...labelled(data, ["actual", "error"]) }))
    } };
  }
};

var DEFAULTS = { cadenceDay: 1 };
var settingsOf = (doc) => ({ ...DEFAULTS, ...doc?.data ?? {} });
var today = (ctx) => new Date(ctx.now).toISOString().slice(0, 10);
function weekOf(day, cadenceDay) {
  const d = /* @__PURE__ */ new Date(`${day}T00:00:00Z`);
  const iso2 = (d.getUTCDay() + 6) % 7 + 1;
  d.setUTCDate(d.getUTCDate() - (iso2 - cadenceDay + 7) % 7);
  return d.toISOString().slice(0, 10);
}
function quarterOf(day, fyStart) {
  const p = periodOf(day, "quarter", fyStart);
  return { period: p.key, label: p.label, start: p.start, end: lastDay(p) };
}
var unitOf = (ctx) => currencyOf(ctx.workspace?.currency);
function requiredCurrency(ctx) {
  const currency = unitOf(ctx);
  if (!currency) throw new Error("Set the workspace currency before recording a forecast.");
  return currency;
}
function liveNumbers(ctx, reads, deals, members, includeOmittedOpen = false) {
  const numbers = systemNumbers(deals, members, unitOf(ctx), includeOmittedOpen);
  if (!deals.length && !reads.access && ctx.caller.role !== "admin" && ctx.caller.role !== "system") {
    for (const n of numbers.values()) n.incomplete = "empty";
  }
  return numbers;
}
function calendar(period) {
  const { period: key, label, start, end, grain, status } = period.data;
  return { period: key, label, start, end, grain, status };
}
function myCall(ctx, reads, period) {
  const me = ctx.caller.userId;
  const week = weekOf(today(ctx), settingsOf(reads.settings).cadenceDay);
  const key = `${period.data.period}|${week}|${me}`;
  const sub = reads.subs.find((s) => s.key === key);
  return { me, week, key, sub };
}
function personal(ctx, reads, period) {
  const me = ctx.caller.userId;
  const source = reads.deals;
  const blocked = source.some((d) => !("ownerId" in d) || !("closeDate" in d));
  const deals = blocked ? [] : source.filter((d) => d.ownerId === me && d.closeDate && d.closeDate >= String(period.data.start) && d.closeDate <= String(period.data.end));
  const total = liveNumbers(ctx, reads, deals, [me]).get(me);
  if (blocked) total.incomplete = "fields";
  return { deals, numbers: numbersOf(total) };
}
function submit(ctx, reads, capture) {
  const period = reads.period;
  if (!period) throw new Error("Pick a period first.");
  if (period.data.status === "closed") throw new Error("That period is closed.");
  const currency = requiredCurrency(ctx);
  const { call, upside, note } = ctx.args;
  if (typeof call !== "number" || !Number.isSafeInteger(call) || call < 0) throw new Error("Give your call as an amount.");
  if (upside != null && !Number.isSafeInteger(upside)) throw new Error("Give upside as an amount.");
  const { me, week, key, sub } = myCall(ctx, reads, period);
  const numbers = capture ? personal(ctx, reads, period).numbers : null;
  const hasSnapshot = !!reads.access && numbers !== null && numbers.openCount !== null;
  const identity = { period: period.data.period, week, member: me, submittedAt: ctx.now };
  const data = {
    ...identity,
    currency,
    call,
    ...upside != null ? { upside } : {},
    ...typeof note === "string" && note ? { note } : {},
    hasSnapshot
  };
  const expect = [
    { collection: "periods", key: period.key, version: period.version },
    { collection: "memberCalls", key, version: sub?.version ?? null }
  ];
  const intents = [{ op: "put", collection: "memberCalls", key, data, expect }];
  if (sub?.data.status !== "submitted") intents.push({ op: "transition", machine: "submission", name: "submit", key });
  if (hasSnapshot) intents.push(snapshot("call", `call|${key}`, { ...identity, ...frozen(numbers) }));
  return { intents, value: {
    call,
    currency,
    week,
    hasSnapshot,
    ...numbers ? { scope: numbers.scope } : {},
    callText: moneyText(currency, call),
    upsideText: upside == null ? "" : ` with ${moneyText(currency, upside)} upside`
  } };
}
var categoryLabel = { won: "Closed won", commit: "Commit", best_case: "Best case", pipeline: "Pipeline", omit: "Omitted", lost: "Closed lost" };
var excludedWins = (count) => `${count} ${count === 1 ? "win" : "wins"} excluded`;
function detail(d) {
  return {
    id: d.id,
    name: d.name ?? "",
    ...nativePrice(d),
    closeDate: d.closeDate ?? null,
    stage: d.stage ?? null,
    category: hasStanding(d) ? categoryLabel[categoryOf(d)] : "Unavailable",
    open: hasStanding(d) ? !d.isClosed && !d.isWon : null
  };
}
function sameUnit(doc, currency) {
  return !!currency && doc.data.currency === currency;
}
function weekOfPeriod(ctx, reads, period) {
  const settings = settingsOf(reads.settings);
  const week = weekOf(today(ctx), settings.cadenceDay);
  const currency = unitOf(ctx);
  const users = reads.users;
  const parent = tree(users, reads.teams ?? []);
  const names = new Map(users.map((u) => [u.id, u.name ?? u.id]));
  const numbers = liveNumbers(ctx, reads, reads.deals, users.map((u) => u.id));
  const thisWeek = reads.subs.filter((x) => x.data.week === week && x.data.status === "submitted");
  const subs = thisWeek.filter((s) => sameUnit(s, currency)).map((x) => ({ member: String(x.data.member), call: Number(x.data.call) }));
  const stale = new Set(thisWeek.filter((s) => !sameUnit(s, currency)).map((s) => String(s.data.member)));
  const latest = /* @__PURE__ */ new Map();
  for (const a of adjustmentHistory(reads)) {
    const key = `${a.data.by}|${a.data.member}`;
    if (a.data.week === week && a.updatedAt >= (latest.get(key)?.updatedAt ?? 0)) latest.set(key, a);
  }
  const adjs = [];
  const staleAdjustments = /* @__PURE__ */ new Set();
  for (const a of latest.values()) {
    const member = String(a.data.member), by = String(a.data.by);
    if (parent.get(member) !== by) continue;
    if (sameUnit(a, currency) && Number.isSafeInteger(a.data.to)) adjs.push({ by, member, field: "call", to: Number(a.data.to), at: a.updatedAt });
    else staleAdjustments.add(member);
  }
  const targets = /* @__PURE__ */ new Map();
  const plan = reads.plan?.[0];
  if (plan?.repMonths) {
    const fy = plan.fyStart ?? 1, [, m0] = String(period.data.start).split("-").map(Number);
    const first = (m0 - fy + 12) % 12;
    for (const [rep, months] of Object.entries(plan.repMonths)) targets.set(rep, months.slice(first, first + 3).reduce(addMoney, 0));
  }
  const rows = rollup(parent, numbers, subs, adjs, targets);
  return { settings, week, users, parent, names, numbers, rows, stale, staleAdjustments, submitted: new Set(subs.map((x) => x.member)) };
}
function onDeal(team, acts) {
  const last = /* @__PURE__ */ new Map();
  for (const a of acts) if (a.personId && typeof a.at === "number" && a.at > (last.get(a.personId) ?? -Infinity)) last.set(a.personId, a.at);
  const rows = team.map((p) => ({ id: p.id, name: p.name ?? "", title: p.title ?? null, role: p.role ? p.role.replace(/_/g, " ") : null, lastAt: last.get(p.id) ?? null }));
  return { team: rows, onDeal: rows.length, engaged: rows.filter((r) => r.lastAt !== null).length };
}
var calls = {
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
    const have = new Map(reads.periods.map((p) => [p.key, p]));
    const intents = [openHistory(ctx.now)];
    for (const q of [now, next]) {
      if (!have.has(q.period)) intents.push({ op: "put", collection: "periods", key: q.period, data: { ...q, grain: "quarter", status: "open" }, expect: [{ collection: "periods", key: q.period, version: null }] });
    }
    const cur = have.get("current");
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
    const period = reads.period;
    if (!period) return { value: { rows: [], root: null, period: null } };
    const { week, parent, names, numbers, rows, submitted, stale, staleAdjustments } = weekOfPeriod(ctx, reads, period);
    const rootId = typeof ctx.args.member === "string" && rows.has(ctx.args.member) ? ctx.args.member : ctx.caller.userId;
    if (!rows.has(rootId)) return { value: { rows: [], root: null, period: calendar(period), week } };
    const children = (m) => [...parent].filter(([, p]) => p === m).map(([id]) => id);
    const shape = (member) => {
      const row = rows.get(member);
      const reports = children(member), due = !submitted.has(member);
      const missing = reports.filter((id) => stale.has(id) || staleAdjustments.has(id)).length;
      const statusLabel = !row.currency ? "Workspace currency unavailable" : stale.has(member) ? `Resubmit in ${row.currency}` : due ? "Update required" : "Submitted";
      return {
        ...row,
        period: period.data.period,
        week,
        person: true,
        isReport: !!row.currency && parent.get(member) === ctx.caller.userId,
        subKey: `${period.data.period}|${week}|${member}`,
        name: names.get(member) ?? member,
        reports: reports.length,
        hasReports: reports.length > 0,
        target: row.currency ? row.target : null,
        reportsCall: row.currency && reports.some((id) => rows.get(id)?.adjustedCall != null) ? row.reportsCall : null,
        reportsCallUnadjusted: row.currency && reports.some((id) => rows.get(id)?.call != null) ? row.reportsCallUnadjusted : null,
        reportsNote: missing ? `Calls or adjustments for ${missing} ${missing === 1 ? "report" : "reports"} need a currency update.` : "",
        status: due ? "due" : "submitted",
        statusLabel: staleAdjustments.has(member) ? `${statusLabel} · old adjustment excluded` : statusLabel
      };
    };
    const top = shape(rootId);
    const list = [top, ...children(rootId).map(shape)];
    const unowned = numbers.get(null);
    if (unowned && !parent.get(rootId)) {
      list.push({
        ...top,
        ...numbersOf(unowned),
        member: "unassigned",
        name: "Unassigned (no Canon owner)",
        target: null,
        call: null,
        adjustedCall: null,
        adjusted: false,
        reportsCall: null,
        reportsCallUnadjusted: null,
        reportsNote: "",
        gap: null,
        coverage: null,
        commitShare: null,
        status: "none",
        statusLabel: "Not forecast",
        reports: 0,
        hasReports: false,
        isReport: false,
        person: false
      });
    }
    return { value: { currency: top.currency, period: calendar(period), week, root: top, rows: list } };
  },
  mine(ctx, reads) {
    const period = reads.period;
    if (!period) return { value: { member: ctx.caller.userId, deals: [], period: null } };
    const { week, sub } = myCall(ctx, reads, period);
    const { deals, numbers } = personal(ctx, reads, period);
    const submitted = sub?.data.status === "submitted";
    const current = sub && sameUnit(sub, numbers.currency);
    return { value: {
      member: ctx.caller.userId,
      period: calendar(period),
      week,
      ...numbers,
      deals: deals.map(detail),
      call: submitted && current ? sub.data.call : null,
      upside: current ? sub.data.upside ?? null : null,
      note: sub?.data.note ?? null,
      status: submitted && current ? "submitted" : "due",
      statusLabel: !numbers.currency ? "Workspace currency unavailable" : submitted && !current ? `Resubmit in ${numbers.currency}. See History for the previous call.` : submitted ? "Submitted" : "Update required"
    } };
  },
  saveCall(ctx, reads) {
    const { intents, value } = submit(ctx, reads, true);
    const snapshotText = value.hasSnapshot ? "Deal snapshot saved." : "No deal snapshot saved. Resubmit the full call this week if you have snapshot access and complete deal details.";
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
    const open = reads.deals.filter((d) => !d.isClosed && !d.isWon);
    return { intents: open.map((d) => ({ op: "dirty", job: "risk", key: d.id })) };
  },
  /** The deal feed: a deal whose forecast fields changed is assessed again. */
  onDeals(ctx) {
    const keys = new Set(ctx.args.changes.map((c) => c.id));
    return { intents: [...keys].map((key) => ({ op: "dirty", job: "risk", key })) };
  },
  /** The activity feed: the deals an activity is about are assessed again (no activity, contacts engaged). */
  onActivities(ctx) {
    const keys = new Set(ctx.args.changes.flatMap((c) => c.targets?.deals ?? []));
    return { intents: [...keys].map((key) => ({ op: "dirty", job: "risk", key })) };
  },
  /**
   * The risk job: each deal's flags from its last 90 days (deals.changesBetween: the close dates it held, its amount and
   * category then and now) and its activities, with evidence built from those values only (engine risksOf). A flag that
   * fires opens its doc, or reopens a dismissed one whose evidence is new; a cleared open flag goes.
   */
  assess(ctx, reads) {
    const keys = ctx.args.keys;
    const deals = new Map(reads.deals.map((d) => [d.id, d]));
    const changes = new Map(reads.changes.map((c) => [c.id, c]));
    const acts = reads.acts;
    const existing = reads.existing;
    const checked = new Set((reads.checked ?? []).map((r) => r.key));
    const legacy = new Map((reads.legacy ?? []).filter((r) => !checked.has(String(r.data.deal))).map((r) => [r.key, r.data]));
    const since = ctx.now - 90 * 864e5;
    const byKey = {};
    for (const id of keys) {
      const deal = deals.get(id);
      const out = byKey[id] = [];
      const change = changes.get(id);
      const before = change?.before ?? deal ?? null, after = deal ?? null;
      const dates = change?.closeDates?.length ? change.closeDates : [after?.closeDate].filter((x) => !!x);
      const history = [
        ...before ? [{ at: since, currency: change?.after?.currency === after?.currency ? before.currency : null, amount: before.amount ?? null, forecastCategory: before.forecastCategory ?? null, stage: before.stage ?? null, isClosed: before.isClosed, isWon: before.isWon, closeDate: dates[0] ?? before.closeDate ?? null }] : [],
        ...dates.slice(1).map((closeDate) => ({ at: since, closeDate })),
        // Intermediate amounts have no matching currency. Only categories can use intermediate samples.
        ...(change?.categories ?? []).map((forecastCategory) => ({ at: since, forecastCategory, isClosed: false, isWon: false })),
        ...after ? [{ at: ctx.now, currency: after.currency, amount: after.amount ?? null, forecastCategory: after.forecastCategory ?? null, stage: after.stage ?? null, isClosed: after.isClosed, isWon: after.isWon, closeDate: after.closeDate ?? null }] : []
      ];
      const fired = deal ? risksOf(deal, history, acts.filter((a) => a.dealId === id && typeof a.at === "number"), DEFAULT_RISK_SETTINGS, ctx.now, moneyText) : [];
      const mine = existing.filter((r) => r.data.deal === id);
      if (deal && [...legacy.values()].some((r) => r.deal === id)) {
        out.push({ op: "put", collection: "checkedDeals", key: id, data: { deal: id }, expect: [{ collection: "checkedDeals", key: id, version: null }] });
      }
      for (const r of fired) {
        const key = `${id}|${r.rule}`, doc = mine.find((x) => x.key === key);
        const owner = deal?.ownerId ?? null;
        const data = { severity: r.severity, evidence: r.evidence, ...owner ? { owner } : {} };
        if (!doc) {
          const original = legacy.get(key);
          const dismissed = original?.status === "dismissed" && (r.rule === "amount_down" || original.evidence === r.evidence);
          const reason = dismissed && original.dismissReason != null ? { dismissReason: original.dismissReason } : {};
          out.push({ op: "put", collection: "activeRisks", key, data: { deal: id, rule: r.rule, ...data, ...reason, since: original?.since ?? ctx.now }, expect: [{ collection: "activeRisks", key, version: null }] });
          if (dismissed) out.push({ op: "transition", machine: "risk", name: "restore", key });
          if (!original && r.severity === "high" && owner) out.push({
            op: "notify",
            to: [owner],
            subject: "Forecast needs review",
            badge: "Forecast",
            message: "Open Inspect to review the risks you can see.",
            link: "inspect"
          });
        } else if (doc.data.evidence !== r.evidence || (doc.data.owner ?? null) !== owner) {
          out.push({ op: "patch", collection: "activeRisks", key, data, ...owner ? {} : { unset: ["owner"] }, expect: [{ collection: "activeRisks", key, version: doc.version }] });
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
    const period = reads.period;
    if (!period) return { value: { rows: [], period: null } };
    const changes = new Map(reads.changes.map((c) => [c.id, c]));
    const risks = /* @__PURE__ */ new Map();
    for (const r of reads.risks) if (r.data.status === "open") risks.set(String(r.data.deal), [...risks.get(String(r.data.deal)) ?? [], String(r.data.evidence)]);
    const rows = reads.deals.filter((d) => d.isClosed === false && "closeDate" in d).map((d) => {
      const c = changes.get(d.id), b = c?.before ?? null;
      const price = nativePrice(d);
      const old = b && amountIn(b, price.currency);
      const amountBefore = c?.after?.currency === price.currency && old !== null && price.amount !== null && old !== price.amount ? old : null;
      const previous = currencyOf(b?.currency);
      const unitChanged = previous && price.currency && previous !== price.currency;
      const dates = c?.closeDates ?? [];
      const first = b?.closeDate ?? dates[0] ?? null;
      const pushed = !!(first && d.closeDate && d.closeDate > first);
      const from = b && hasStanding(b) ? standingOf(b) : null, to = hasStanding(d) ? standingOf(d) : null;
      const flags = risks.get(d.id) ?? [];
      return {
        id: d.id,
        name: d.name ?? "",
        ownerId: d.ownerId ?? null,
        companyName: d.companyName ?? null,
        ...price,
        closeDate: d.closeDate ?? null,
        stage: d.stage ?? null,
        category: to ? categoryLabel[to] : "Unavailable",
        amountBefore,
        amountDown: amountBefore !== null && price.amount !== null && price.amount < amountBefore,
        amountWas: unitChanged ? `Currency changed from ${previous} to ${price.currency}` : amountBefore === null ? "" : `Was ${moneyText(price.currency, amountBefore)}`,
        pushed,
        datesHeld: dates.length > 1 ? `Close date moved ${dates.join(" → ")}` : "",
        categoryMove: from && to && from !== to ? `${categoryLabel[from]} → ${categoryLabel[to]}` : "",
        moved: !!(from && to && from !== to),
        risks: flags.join(" · "),
        riskCount: flags.length,
        atRisk: flags.length > 0,
        mine: d.ownerId === ctx.caller.userId
      };
    });
    return { value: { period: calendar(period), days: ctx.args.days ?? 7, rows } };
  },
  /**
   * What moved in the quarter's amount between two dates (engine moves: start + the steps = end, checked), the category
   * moves, and where the deals of Commit and of Best case went (engine flow).
   */
  moved(ctx, reads) {
    const period = reads.period;
    if (!period) return { value: { period: null, steps: [], categoryMoves: [], flows: [] } };
    const p = { start: String(period.data.start), end: String(period.data.end) };
    const source = reads.changes;
    const blocked = source.some(({ before, after }) => before && !("closeDate" in before) || after && !("closeDate" in after));
    const changes = blocked ? [] : source;
    const names = new Map(changes.map((c) => [c.id, (c.after ?? c.before)?.name ?? c.id]));
    const m = moves(changes, p, unitOf(ctx));
    const STEP = { new: "New", moved_in: "Moved in", increased: "Increased", decreased: "Decreased", slipped: "Slipped", moved_out: "Pulled out of the quarter", lost: "Lost" };
    const steps = Object.entries(m.buckets).filter(([, b]) => b.deals.length).map(([k, b]) => ({ step: STEP[k], amount: b.amount, deals: b.deals.length, names: b.deals.map((d) => names.get(d.id)).join(", ") }));
    const END = { won: "Won", upgraded: "Upgraded", downgraded: "Downgraded", idle: "Unchanged", slipped: "Slipped", lost: "Lost" };
    const flows = ["commit", "best_case"].flatMap((from) => {
      const f = flow(m, from);
      return [
        ...Object.entries(f.ends).filter(([, e]) => e.deals.length).map(([k, e]) => ({ from: categoryLabel[from], to: END[k], amount: e.amount, deals: e.deals.length, names: e.deals.map((id) => names.get(id)).join(", ") })),
        ...f.into.length ? [{ from: categoryLabel[from], to: "Came in", amount: f.into.reduce((n, x) => addMoney(n, x.amount), 0), deals: f.into.length, names: f.into.map((x) => names.get(x.id)).join(", ") }] : []
      ];
    });
    const available = !!m.currency && m.compared.length > 0;
    const value = (amount) => available ? amount : null;
    return { value: {
      period: calendar(period),
      currency: m.currency,
      excludedCount: m.excludedCount,
      excludedCurrencies: m.excludedCurrencies,
      scope: blocked ? "Movement needs visible close dates." : m.scope,
      excluded: m.excluded.map((x) => ({ ...x, deal: names.get(x.id) })),
      available,
      start: value(m.start),
      end: value(m.end),
      won: value(m.won.amount),
      newAmount: value(addMoney(m.buckets.new.amount, m.buckets.moved_in.amount)),
      up: value(m.buckets.increased.amount),
      down: value(m.buckets.decreased.amount),
      slipped: value(addMoney(m.buckets.slipped.amount, m.buckets.moved_out.amount)),
      lost: value(m.buckets.lost.amount),
      // The waterfall's money mode always prints dollars. Its number mode takes major units.
      startUnits: value(m.start / 100),
      endUnits: value(m.end / 100),
      steps: steps.map((step) => ({ ...step, units: step.amount / 100 })),
      categoryMoves: m.categoryMoves.map((c) => ({ ...c, deal: names.get(c.id), from: categoryLabel[c.from], to: categoryLabel[c.to] })),
      flows
    } };
  },
  /**
   * Close a period: each member's call at its accuracy week (the Nth week anyone submitted in it, `settings.accuracyWeek`,
   * 4 by default) against what their part of the tree actually won (engine accuracyOf), and the period's final won.
   * Run once the quarter is over; a closed period's calls stay as they were.
   */
  closePeriod(ctx, reads) {
    const period = reads.period;
    if (!period) throw new Error("Pick the period to close.");
    if (period.key === "current") throw new Error("Close a quarter by its own name, not the current one.");
    if (period.data.status === "closed") throw new Error(`${String(period.data.label)} is already closed.`);
    if (String(period.data.end) >= today(ctx)) throw new Error(`${String(period.data.label)} isn't over until ${String(period.data.end)}. Close it after that.`);
    const weekN = Math.max(1, Number(reads.settings?.data.accuracyWeek ?? 4));
    const users = reads.users;
    const parent = tree(users, reads.teams ?? []);
    const currency = requiredCurrency(ctx);
    const numbers = systemNumbers(reads.deals, users.map((u) => u.id), currency);
    const rows = rollup(parent, numbers, [], [], /* @__PURE__ */ new Map());
    const saved = reads.subs;
    const entries = new Map([...reads.originals ?? [], ...saved].map((x) => [x.key, x]));
    const subs = [...entries.values()].filter((x) => x.data.status === "submitted");
    const weeks = [...new Set(subs.map((x) => String(x.data.week)))].sort();
    const week = weeks[Math.min(weekN, weeks.length) - 1] ?? null;
    const intents = [];
    const existing = new Map(reads.existing.map((d) => [d.key, d]));
    for (const sub of subs.filter((x) => x.data.week === week)) {
      const member = String(sub.data.member), row = rows.get(member);
      if (!row) continue;
      if (!reads.access) throw new Error("Forecast is setting up saved results. Close this quarter after setup finishes.");
      const actual = row.won;
      const call = sameUnit(sub, currency) ? Number(sub.data.call) : null;
      const comparison = call !== null && actual !== null && row.wonComplete ? accuracyOf(call, actual) : null;
      const note = row.wonExcluded ? `${excludedWins(row.wonExcluded)}. Accuracy unavailable.` : !row.wonComplete ? "Win amounts unavailable" : call === null ? "Call currency unverified or different" : "";
      const key = `${period.data.period}|${member}`;
      intents.push(snapshot("accuracy", key, {
        period: period.data.period,
        member,
        week,
        currency,
        call,
        callText: moneyText(currencyOf(sub.data.currency), sub.data.call),
        actual,
        error: comparison?.error ?? null,
        accuracy: comparison?.accuracy ?? null,
        excludedCount: row.wonExcluded,
        exclusions: note
      }, existing.get(key)?.version ?? null));
    }
    const all = numbersOf([...numbers.values()].reduce(merge, totals(currency)));
    const finalWon = all.won, wonExcluded = all.wonExcluded;
    const finalWonText = `${moneyText(currency, finalWon)}${wonExcluded ? ` · ${excludedWins(wonExcluded)}` : ""}`;
    const members = intents.length;
    intents.push({ op: "put", collection: "periodResults", key: period.key, data: {
      period: period.key,
      currency,
      ...finalWon === null ? {} : { finalWon },
      wonExcluded,
      finalWonText
    }, expect: [{ collection: "periodResults", key: period.key, version: null }] });
    intents.unshift({
      op: "patch",
      collection: "periods",
      key: period.key,
      data: { status: "closed", closedAt: ctx.now },
      expect: [
        { collection: "periods", key: period.key, version: period.version },
        ...saved.map(({ key, version }) => ({ collection: "memberCalls", key, version }))
      ],
      require: {
        count: { view: "submissions.forPeriod", args: { period: { doc: "period" } } },
        atLeast: saved.length,
        atMost: saved.length
      }
    });
    return { intents, value: { label: period.data.label, members, week, finalWon, currency, wonExcluded, finalWonText } };
  },
  /** The deal page's Forecast panel (P6): the deal's forecast category, close date and next step; its risks are a view. */
  dealPanel(_ctx, reads) {
    const deal = reads.deal[0];
    if (!deal) return { value: { category: null } };
    return { value: { category: hasStanding(deal) ? categoryLabel[standingOf(deal)] : "Unavailable", closeDate: deal.closeDate ?? null, nextStep: deal.nextStep ?? null } };
  },
  /**
   * The weekly freeze (daily, a schedule): each member's numbers and call this week, as they stand now, kept per
   * week so history, trend and accuracy never read the past again. On the cadence day it also tells everyone whose
   * call is due.
   */
  freezeWeek(ctx, reads) {
    const period = reads.period;
    if (!period) return { intents: [] };
    requiredCurrency(ctx);
    const { settings, week, users, rows, submitted } = weekOfPeriod(ctx, reads, period);
    const existing = new Map(reads.existing.map((d) => [d.key, d]));
    const asOf = today(ctx);
    const intents = [openHistory(ctx.now)];
    for (const row of rows.values()) {
      const key = `${period.data.period}|${week}|${row.member}`;
      intents.push(snapshot("week", key, {
        period: period.data.period,
        week,
        member: row.member,
        top: !row.parent,
        asOf,
        ...frozen(row),
        target: row.target,
        call: row.adjustedCall
      }, existing.get(key)?.version ?? null));
    }
    const iso2 = (new Date(ctx.now).getUTCDay() + 6) % 7 + 1;
    const due = iso2 === settings.cadenceDay ? users.filter((u) => u.isActive !== false && !submitted.has(u.id)).map((u) => u.id) : [];
    for (let i = 0; i < due.length; i += 50) intents.push({ op: "notify", to: due.slice(i, i + 50), subject: "Your forecast call is due", badge: "Forecast", message: `Submit your call for the week of ${week}.`, link: "mine" });
    return { intents, value: { week, members: rows.size } };
  },
  /**
   * The deals behind a member's numbers in the period, as the Team page counts them: theirs and their tree's, plus the
   * deals no member owns for a top-level member. Total (won and commit), closed won and open, by category.
   */
  memberDeals(ctx, reads) {
    const period = reads.period;
    const member = String(ctx.args.member);
    if (!period) return { value: { deals: [] } };
    const users = reads.users;
    const parent = tree(users, reads.teams ?? []);
    const names = new Map(users.map((u) => [u.id, u.name ?? u.id]));
    const under = (m) => {
      for (let p = m; p; p = parent.get(p)) if (p === member) return true;
      return false;
    };
    const top = parent.get(member) === null;
    const source = reads.deals;
    const blocked = source.some((d) => !("ownerId" in d) || !("closeDate" in d));
    const deals = blocked ? [] : source.filter((d) => d.ownerId && names.has(d.ownerId) ? under(d.ownerId) : top);
    const grouped = liveNumbers(ctx, reads, deals, users.map((u) => u.id), true);
    const total = [...grouped.values()].reduce(merge, totals(unitOf(ctx)));
    if (blocked) total.incomplete = "fields";
    const n = numbersOf(total);
    const rows = deals.map((d) => ({
      ...detail(d),
      companyName: d.companyName ?? null,
      owner: d.ownerId && names.has(d.ownerId) ? names.get(d.ownerId) : "No Canon owner"
    }));
    return { value: { period: calendar(period), deals: rows, ...n, total: n.commit } };
  },
  /** A deal's insights: its activity, newest first, how many people it has reached, and when it was last touched. */
  insights(ctx, reads) {
    const deal = reads.deal[0];
    if (!deal) return { value: { deal: null, activities: [], team: [] } };
    const acts = reads.acts.filter((a) => typeof a.at === "number").sort((a, b) => b.at - a.at);
    const last = acts[0]?.at ?? null;
    return { value: {
      deal: { name: deal.name ?? "", ...nativePrice(deal), closeDate: deal.closeDate ?? null, category: hasStanding(deal) ? categoryLabel[standingOf(deal)] : "Unavailable", nextStep: deal.nextStep ?? null },
      lastAt: last,
      daysSince: last === null ? null : Math.floor((ctx.now - last) / 864e5),
      count: acts.length,
      people: new Set(acts.map((a) => a.personId).filter(Boolean)).size,
      // The people on the deal (deals.people, 1.6.0), each with their role and when activity last named them.
      ...onDeal(reads.team, acts),
      activities: acts.map((a) => ({ id: a.id, at: a.at, kind: a.kind ?? "", subject: a.subject ?? null, outcome: a.outcome ?? null }))
    } };
  }
};
export {
  calls,
  weekOf
};

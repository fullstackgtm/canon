/**
 * Signal backtest (docs/signal-backtest.md): how often each signal class showed up before won deals versus lost
 * ones. Pure, so the rules below are tested directly (tests/signalBacktest.test.ts).
 *
 * Rules, in order:
 * 1. Only closed new-business deals compare: expansion and renewal deals are sold to customers already.
 * 2. One deal per account, its most recent closed one. An account with both a won and a lost deal is left out.
 * 3. A signal counts only when it happened inside the window before the opportunity opened.
 * 4. Present: a dated sighting inside the window. Absent: Canon watched that source for the account from the
 *    window's start and saw nothing. Anything else is unknown, and unknowns are left out of both rates.
 */
import { isSalesRole, roleTitle } from "./signals/hiring.ts";

export const DAY_MS = 24 * 60 * 60_000;
export const DEFAULT_WINDOW_DAYS = 90;
/** Below this many known accounts on either side, a class's rates are shown as too thin to act on. */
export const MIN_KNOWN = 10;

export type SignalSource = "job" | "site" | "blog";
export type SignalClass = "hiring_sales" | "hiring_other" | "job_reposted" | "site_updated" | "blog_post";

export const SIGNAL_CLASSES: { id: SignalClass; label: string; source: SignalSource }[] = [
  { id: "hiring_sales", label: "Hiring for sales", source: "job" },
  { id: "hiring_other", label: "Hiring, other roles", source: "job" },
  { id: "job_reposted", label: "Job reposted", source: "job" },
  { id: "site_updated", label: "Website updated", source: "site" },
  { id: "blog_post", label: "Blog post", source: "blog" },
];

/** The class of one observed signal, from its bucket and trigger. Social links carry no timing and have none. */
export function signalClass(bucket: string, trigger: string): SignalClass | null {
  if (bucket === "job") {
    if (/^reposted:/i.test(trigger)) return "job_reposted";
    return isSalesRole(roleTitle(trigger)) ? "hiring_sales" : "hiring_other";
  }
  if (bucket === "site") return "site_updated";
  if (bucket === "blog") return "blog_post";
  return null;
}

export type BacktestDeal = {
  id: string;
  accountKey: string;
  domain: string | null;
  dealType: string;
  isClosed: boolean;
  isWon: boolean;
  /** When the opportunity opened (the CRM's created date when synced). */
  openedAt: number;
  closedAt: number;
};

/**
 * One observation for a domain. `at` is when the signal happened (Canon's sighting when the source gives no date);
 * `seenAt` is when Canon looked, which is what proves the source was watched. A class of null is a sighting that
 * only proves watching (a signal gone, or a kind no class covers).
 */
export type BacktestSighting = { domain: string; source: SignalSource; signalClass: SignalClass | null; at: number; seenAt: number };

export type ClassResult = {
  signalClass: SignalClass;
  label: string;
  won: { present: number; known: number };
  lost: { present: number; known: number };
  /** Share of known won accounts with the signal, null when none are known. */
  wonRate: number | null;
  lostRate: number | null;
  /** wonRate minus lostRate, in percentage points; null unless both are known. */
  differencePts: number | null;
  enoughData: boolean;
};

export type BacktestResult = {
  windowDays: number;
  compared: { won: number; lost: number };
  excluded: { notNewBusiness: number; open: number; noDomain: number; bothOutcomes: number; olderDealSameAccount: number };
  classes: ClassResult[];
};

/** Rules 1 and 2: the deals that compare, one per account. */
export function comparableDeals(deals: BacktestDeal[]) {
  const excluded = { notNewBusiness: 0, open: 0, noDomain: 0, bothOutcomes: 0, olderDealSameAccount: 0 };
  const byAccount = new Map<string, BacktestDeal[]>();
  for (const deal of deals) {
    if (!deal.isClosed) { excluded.open++; continue; }
    if (deal.dealType !== "new_business") { excluded.notNewBusiness++; continue; }
    if (!deal.domain) { excluded.noDomain++; continue; }
    byAccount.set(deal.accountKey, [...(byAccount.get(deal.accountKey) ?? []), deal]);
  }
  const kept: BacktestDeal[] = [];
  for (const group of byAccount.values()) {
    if (group.some((d) => d.isWon) && group.some((d) => !d.isWon)) { excluded.bothOutcomes += group.length; continue; }
    const latest = group.reduce((a, b) => (b.closedAt > a.closedAt || (b.closedAt === a.closedAt && b.id > a.id) ? b : a));
    excluded.olderDealSameAccount += group.length - 1;
    kept.push(latest);
  }
  return { kept, excluded };
}

export type Presence = "present" | "absent" | "unknown";

/** Rules 3 and 4 for one deal and one class. */
export function presence(deal: BacktestDeal, cls: SignalClass, sightings: BacktestSighting[], windowDays: number): Presence {
  const source = SIGNAL_CLASSES.find((c) => c.id === cls)!.source;
  const start = deal.openedAt - windowDays * DAY_MS;
  const fromSource = sightings.filter((s) => s.domain === deal.domain && s.source === source);
  if (fromSource.some((s) => s.signalClass === cls && s.at >= start && s.at < deal.openedAt)) return "present";
  // Watching began when Canon first looked at the source for the domain, whatever it saw.
  const watchedFrom = Math.min(Infinity, ...fromSource.map((s) => s.seenAt));
  return watchedFrom <= start ? "absent" : "unknown";
}

const rate = (side: { present: number; known: number }) => (side.known === 0 ? null : side.present / side.known);

export function backtest(deals: BacktestDeal[], sightings: BacktestSighting[], windowDays = DEFAULT_WINDOW_DAYS): BacktestResult {
  const { kept, excluded } = comparableDeals(deals);
  const byDomain = new Map<string, BacktestSighting[]>();
  for (const s of sightings) byDomain.set(s.domain, [...(byDomain.get(s.domain) ?? []), s]);
  const classes = SIGNAL_CLASSES.map(({ id, label }): ClassResult => {
    const won = { present: 0, known: 0 };
    const lost = { present: 0, known: 0 };
    for (const deal of kept) {
      const p = presence(deal, id, byDomain.get(deal.domain!) ?? [], windowDays);
      if (p === "unknown") continue;
      const side = deal.isWon ? won : lost;
      side.known++;
      if (p === "present") side.present++;
    }
    const wonRate = rate(won);
    const lostRate = rate(lost);
    return {
      signalClass: id, label, won, lost, wonRate, lostRate,
      differencePts: wonRate === null || lostRate === null ? null : Math.round((wonRate - lostRate) * 1000) / 10,
      enoughData: won.known >= MIN_KNOWN && lost.known >= MIN_KNOWN,
    };
  });
  return {
    windowDays,
    compared: { won: kept.filter((d) => d.isWon).length, lost: kept.filter((d) => !d.isWon).length },
    excluded,
    classes,
  };
}

/** When a synced deal opened: the CRM's own created date, else when Canon created the row. */
export function dealOpenedAt(rawData: unknown, createdAt: number): number {
  const raw = (rawData ?? {}) as Record<string, any>;
  const candidates = [raw.CreatedDate, raw.createdate, raw.properties?.createdate, raw.createdAt];
  for (const value of candidates) {
    const t = typeof value === "number" ? value : typeof value === "string" ? Date.parse(value) : NaN;
    if (Number.isFinite(t) && t > 0) return t;
  }
  return createdAt;
}

/** The strong triggers before a workspace decides: hiring for sales, the usual budget-is-moving sign. */
export const DEFAULT_STRONG: SignalClass[] = ["hiring_sales"];
/** A class the backtest suggests as strong: enough known accounts and at least this many points ahead before wins. */
export const SUGGEST_MIN_POINTS = 10;

export function suggestedStrong(result: Pick<BacktestResult, "classes">): SignalClass[] {
  return result.classes.filter((c) => c.enoughData && (c.differencePts ?? 0) >= SUGGEST_MIN_POINTS).map((c) => c.signalClass);
}

export const isSignalClass = (value: string): value is SignalClass => SIGNAL_CLASSES.some((c) => c.id === value);

export type PriorityTier = "full" | "light" | "nurture" | "off";

/** What each tier gets, as the target account list plays it. */
export const TIER_PLAY: Record<PriorityTier, { label: string; play: string }> = {
  full: { label: "Strong trigger", play: "Personalized outreach, a gift and an executive dinner" },
  light: { label: "Weaker trigger", play: "Light-touch outreach and targeted nurture" },
  nurture: { label: "Fit only", play: "Ads and nurture" },
  off: { label: "Outside every ICP", play: "Off the list" },
};

/**
 * Layer one, fit, is the gate: outside every ICP is off the list whatever its signals. Layers two and three,
 * signals, only raise priority: a strong class makes it full, any other recent signal light.
 */
export function priorityTier(fits: boolean, recentClasses: readonly SignalClass[], strong: readonly SignalClass[]): PriorityTier {
  if (!fits) return "off";
  if (recentClasses.some((c) => strong.includes(c))) return "full";
  return recentClasses.length ? "light" : "nurture";
}

import { interfaceOf } from "../../../modules/kernel/interfaces";
import type { ModuleManifest } from "../../../modules/kernel/manifest";
import { ACTIVITY_OBJECT } from "../../../modules/kernel/reportLanguage";
import { feedOf } from "../connectors/registry";

export const RECORD_SOURCES = {
  deals: { object: "deal", aliases: {} },
  companies: { object: "account", aliases: {} },
  people: { object: "contact", aliases: { name: "fullName", companyId: "accountId" } },
  activities: { object: ACTIVITY_OBJECT, aliases: { kind: "type" } },
} satisfies Record<string, { object: string; aliases: Record<string, string> }>;

export const DATA_LABELS = {
  deals: "deals",
  companies: "companies",
  people: "people",
  users: "team members",
  teams: "teams",
  targets: "targets",
  calls: "recorded calls",
  conversations: "conversations",
  stageHistory: "deal stage history",
  dealState: "deal assessments",
  audiences: "audiences",
  observations: "recorded interactions",
  match: "people or companies to match",
  activities: "activities",
};

export type DataSource = keyof typeof DATA_LABELS;
export type DataCoverage = { count: number; fields?: Record<string, { label: string; filled: number }> };
type ReadinessRow = {
  source: string;
  label: string;
  count: number;
  field?: string;
  fieldLabel?: string;
  filled?: number;
  ok: boolean;
  kind: "data" | "module" | "feed";
};
export type Readiness = { score: number; blocker: string | null; rows: ReadinessRow[] };

const FEED_NAMES: Record<string, string> = {
  web: "website events",
  usage: "product usage",
  checkins: "check-ins",
  senders: "LinkedIn senders",
  touches: "LinkedIn activity",
};
/**
 * Fields a module may read whose emptiness is a normal state, never a gap: an active member has no end date, an open
 * deal no close time, a deal no next step or splits until someone adds them. They don't count against readiness.
 */
const NORMALLY_EMPTY: Partial<Record<DataSource, ReadonlySet<string>>> = {
  users: new Set(["endDate", "startDate", "department", "title"]),
  deals: new Set(["closedAt", "nextStep", "lossReason", "splits", "products", "custom", "crmProvider", "crmId", "source", "probability", "updatedAt", "isClosed", "isWon"]),
  people: new Set(["suppression", "phone", "linkedinUrl", "lifecycleStage"]),
  stageHistory: new Set(["leftAt", "fromStage"]),
};
const sentenceCase = (name: string) => name.charAt(0).toUpperCase() + name.slice(1);
const words = (id: string) => id.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[-_]/g, " ");

export function scoreReadiness(
  manifest: Pick<ModuleManifest, "reads" | "uses" | "needs" | "feeds">,
  data: Partial<Record<DataSource, DataCoverage>>,
  enabled: ReadonlySet<string>,
  received: ReadonlySet<string>,
  titles: ReadonlyMap<string, string>,
): Readiness {
  const entries: Array<{ row: ReadinessRow; score: number; blocker: string }> = [];
  for (const source of Object.keys(manifest.uses ?? {})) {
    const label = titles.get(source) ?? sentenceCase(words(source.split("/").at(-1) ?? source));
    const count = Number(enabled.has(source));
    entries.push({ row: { source, label, count, ok: count === 1, kind: "module" }, score: count, blocker: `Needs the ${label} module` });
  }
  for (const name of manifest.needs ?? []) {
    const label = interfaceOf(name).label, count = Number(enabled.has(name));
    entries.push({ row: { source: name, label, count, ok: count === 1, kind: "module" }, score: count, blocker: `Needs a module that provides ${label.toLowerCase()}` });
  }
  for (const [source, spec] of Object.entries(manifest.feeds ?? {})) {
    // Canon writes this one for every workspace, so there is nothing to connect.
    const connector = feedOf(spec.feed)?.connector;
    if (connector?.scope === "workspace" && connector.auth === "canon") continue;
    const name = FEED_NAMES[source] ?? words(source);
    const count = Number(received.has(spec.feed));
    entries.push({ row: { source, label: sentenceCase(name), count, ok: count === 1, kind: "feed" }, score: count, blocker: `Needs a ${name} feed connected` });
  }
  for (const source of Object.keys(DATA_LABELS) as DataSource[]) {
    const granted: readonly string[] | undefined = manifest.reads?.[source];
    const coverage = data[source];
    if (!granted || !coverage) continue;
    const { count, fields } = coverage;
    const label = DATA_LABELS[source];
    let weakest: { field: string; label: string; filled: number } | undefined;
    for (const field of granted) {
      if (NORMALLY_EMPTY[source]?.has(field)) continue;
      const value = fields?.[field];
      if (value && (!weakest || value.filled < weakest.filled)) weakest = { field, ...value };
    }
    const score = count === 0 ? 0 : weakest?.filled ?? 1;
    entries.push({
      row: { source, label: sentenceCase(label), count, ...(count > 0 && weakest ? { field: weakest.field, fieldLabel: weakest.label, filled: weakest.filled } : {}), ok: score === 1, kind: "data" },
      score,
      blocker: count === 0 || !weakest ? `No ${label} yet` : `${weakest.label} on ${Math.round(100 * score)}% of ${label}`,
    });
  }
  const mean = entries.length ? entries.reduce((sum, entry) => sum + entry.score, 0) / entries.length : 1;
  // A missing module or feed is a hard requirement: however full the data, the module can't run without it.
  const score = entries.some((e) => e.row.kind !== "data" && !e.row.ok) ? Math.min(mean, 0.3) : mean;
  const weakest = entries.reduce<(typeof entries)[number] | undefined>((worst, entry) =>
    !worst || entry.score < worst.score || (entry.score === worst.score && worst.row.kind === "data" && worst.row.count > 0 && entry.row.count === 0) ? entry : worst, undefined);
  return { score, blocker: score >= 0.95 ? null : weakest?.blocker ?? null, rows: entries.map(({ row }) => row) };
}

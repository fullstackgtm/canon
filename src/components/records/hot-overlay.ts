/**
 * A listed row with its live hot row (objects.hotRows) laid over it, so an edit shows at once and other people's
 * edits arrive live. Pure of React, so a test drives it directly.
 */
import { overContactRow } from "../../../convex/lib/canon/policy.ts";
import { statusListed, type ListRow } from "../../../convex/lib/objects/listSpec.ts";

export type HotRow = { streamId: string; version: number; title: string; values: Record<string, unknown>; updatedAt: number; lifecycle: { status: ListRow["status"] }; /** A meeting without its words, which a list read has if the viewer may read them (convex/lib/meetingWords.ts): a newer one asks for that read (use-object-list.ts). */ withheld?: true };

/** The field that titles a company or person: its hot row's `title` is empty when the stream never resolved it. */
const REGISTER_TITLE: Record<string, string> = { account: "name", contact: "fullName" };

/** The stream a row's hot row is keyed by: a company's or person's `stream` (none until worked), any other record's id. */
export const streamOf = (row: ListRow & { stream?: string | null }): string | null => (row.object in REGISTER_TITLE ? row.stream ?? null : row.id);

/**
 * `row` as its hot row has it, when the hot row is at least as new. A company's or person's hot row carries only the
 * fields a person edits that its stream resolved (objects.hotRows), so the register keeps the rest: fit, ICPs, revenue,
 * a contact's company, a country only an import gave. A formula or rollup is never on a hot row (CP7c): the listed
 * row's stays until the next read. Null when the record left the list (archived or restored since the page loaded).
 */
export function overlaid<R extends ListRow>(row: R, hot: HotRow | null | undefined, deleted = false): R | null {
  const titled = REGISTER_TITLE[row.object];
  if (hot === null && titled === undefined) return null;
  if (!hot || hot.version < row.version) return row;
  if (!statusListed(hot.lifecycle.status, deleted)) return null;
  const title = titled === undefined ? hot.withheld ? row.title : hot.title : Object.hasOwn(hot.values, titled) ? String(hot.values[titled] ?? "") : row.title;
  const values = row.object === "contact" ? overContactRow(row.values, hot.values) : hot.values;
  return { ...row, version: hot.version, title, values: { ...row.values, ...(values as ListRow["values"]) }, updatedAt: hot.updatedAt, status: hot.lifecycle.status };
}

/**
 * A records.list company or person row, its fields flat on the row, with a newer hot row laid over it by the rule of
 * `overlaid`. A hot row at the row's own version changes nothing: the row then already holds what a person just set on
 * it, which the stream's last answer must not hide. A company's cleared status reads as `new`, as the register stores
 * it (a person's triage status is the register's alone, so no hot row carries it).
 */
export function overlaidParty<R extends { stream?: string; ledgerVersion?: number }>(row: R, hot: HotRow | null | undefined): R {
  if (!hot || hot.version <= (row.ledgerVersion ?? 0)) return row;
  const next: Record<string, unknown> = { ...row, ledgerVersion: hot.version };
  for (const [field, value] of Object.entries(overContactRow(row, hot.values))) if (!field.startsWith("custom.")) next[field] = field === "status" ? value ?? "new" : value ?? undefined;
  return next as R;
}

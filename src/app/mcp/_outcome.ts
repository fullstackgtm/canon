/**
 * Whether a call that returned normally changed nothing. Some writes answer a refusal as a value ({ status: "conflict" }),
 * so without this an agent or a script reads a refused write as a done one. Shared by /mcp (isError), the canon CLI
 * (its exit code follows isError) and Ask Canon.
 */
const REFUSED = new Set(["conflict", "error", "failed", "rejected", "denied", "refused", "stale", "invalid", "not_found", "forbidden"]);
/** Actions whose own success reads as a refusal. A confirmed call passes the action it ran, not `confirm`. */
const askedFor = (status: string, action: string) =>
  (status === "rejected" && /^(reject|discard|decide)/.test(action)) || (status === "denied" && /^(deny|decline)/.test(action));

const text = (v: unknown): string | null => {
  if (typeof v === "string" && v) return v;
  if (Array.isArray(v) && v.length) return v.map((e) => (typeof e === "string" ? e : typeof (e as { message?: unknown })?.message === "string" ? (e as { message: string }).message : JSON.stringify(e))).join("; ");
  return null;
};
const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const count = (v: unknown) => (typeof v === "number" ? v : 0);

/** Why every row of a batch was refused, or null when one applied. */
function everyRowRefused(rows: unknown[]): string | null {
  if (rows.length === 0) return null;
  const refusals = rows.map((row) => (isObject(row) ? outcomeError(isObject(row.result) ? row.result : row) : null));
  return refusals.every((why) => why !== null) ? `no row applied: ${[...new Set(refusals)].slice(0, 3).join("; ")}` : null;
}

/** A run's tally over many rows (a patch plan's providerResult, a source refreshed on a selection) where none applied. */
function noneApplied(tally: unknown): string | null {
  if (!isObject(tally) || tally.applied !== 0 || count(tally.unchanged) > 0) return null;
  const [failed, skipped] = [count(tally.failed), count(tally.skipped)];
  if (failed + skipped === 0) return null;
  return `no row applied: ${failed} failed, ${skipped} skipped${text(tally.error) ? ` (${text(tally.error)})` : ""}`;
}

/** Rows a patch plan had applied when it stopped: with a refusal, the call changed something and then failed. */
export const rowsApplied = (result: unknown) => (isObject(result) && isObject(result.providerResult) ? count(result.providerResult.applied) : 0);

/**
 * Why a call did not do what it was asked, or null when it did. Nothing changed, with one exception: a patch plan
 * whose rows failed part way, whose reason says how many had applied. Seen shapes: { status: "conflict" } (a stale edit), { status:
 * "invalid", errors } (values the object refuses), { refused } (a manual automation whose approver left), { ok: false },
 * { results: [{ result }] } with every row refused (canon_records), { upserted: 0, rejected: [...] } (an upsert),
 * { proposed: 0, unchanged: 0, rejected: [...] } (facts), and { status: "done", value } around a method's own answer: a
 * spent lookup limit or a tally with no row applied, while a lookup that found nothing did run. A batch with at least
 * one applied row is not a refusal: its rows say which failed.
 *
 * This reads the shapes above and no others. A write that answers a refusal some other way still reads as done, until
 * writes state their own outcome (docs/headless-surfaces.md, H5).
 */
export function outcomeError(result: unknown, action = ""): string | null {
  if (Array.isArray(result)) return everyRowRefused(result);
  if (!isObject(result)) return null;
  if (result.ok === false) return text(result.error) ?? text(result.errors) ?? "it did not apply";
  // A count or a list of refused rows sits beside rows that applied; only a reason (or true) refuses the call.
  if (result.refused === true || (typeof result.refused === "string" && result.refused)) return text(result.refused) ?? "refused";
  if (typeof result.status === "string" && REFUSED.has(result.status) && !askedFor(result.status, action)) {
    const why = text(result.message) ?? text(result.error) ?? text(result.errors);
    const applied = rowsApplied(result);
    return `${result.status}${why ? `: ${why}` : ""}${applied > 0 ? ` (${applied} already applied)` : ""}`;
  }
  if (result.status === "applied") {
    const none = noneApplied(result.providerResult);
    if (none) return none;
  }
  if (result.status === "done" && isObject(result.value)) {
    if (result.value.status === "limit_reached") return text(result.value.message) ?? "limit reached";
    const none = noneApplied(result.value);
    if (none) return none;
  }
  if (Array.isArray(result.results)) {
    const none = everyRowRefused(result.results);
    if (none) return none;
  }
  if ((result.upserted === 0 || result.proposed === 0) && count(result.unchanged) === 0 && Array.isArray(result.rejected) && result.rejected.length > 0) return "no row applied: every row was rejected";
  return null;
}

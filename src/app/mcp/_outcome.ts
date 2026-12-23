/**
 * What a write's answer says about whether it did what it was asked. Each hosted write names one of these readers next
 * to its function (_canonJobTools.ts `m` and `a`, CanonTool `refused`), and the compiler asks for one wherever the
 * function answers more than nothing or an id. Shared by /mcp (isError), the canon CLI (its exit code follows isError),
 * the record API and Ask Canon.
 */

/**
 * Why the call did not do what it was asked, or null when it did. A reason never says that nothing changed: the function
 * may have paused a rule, saved an audit row or spent a lookup before it refused, and its answer can't rule that out.
 */
export type Why = string | null;
export type Refusal<A = unknown> = (answer: A) => Why;

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const count = (v: unknown) => (typeof v === "number" ? v : 0);
type Problem = string | { message: string };
const words = (problems: readonly Problem[] | undefined) => (problems ?? []).map((p) => (typeof p === "string" ? p : p.message)).join("; ");

/** The function throws when it refuses, so an answer means it ran. */
export const ran: Refusal = () => null;

/** An empty answer means the function did not do it, for this reason. */
export const orNothing = (why: string): Refusal => (answer) => (answer === null || answer === false ? why : null);

/** The function answers its own reason when it refuses (startRun, runOnRecord). */
export const mayRefuse = (answer: { refused?: string | null } | { runId: unknown }): string | null => ("refused" in answer && answer.refused) || null;

/** A record's save: applied, proposed or unchanged, or a refusal. */
type Save = { status: string; errors?: readonly Problem[]; version?: number };
export const saved = ({ status, errors, version }: Save): string | null => {
  if (status !== "conflict" && status !== "invalid") return null;
  return errors?.length ? `${status}: ${words(errors)}` : version !== undefined ? `${status}: the record is at version ${version}` : status;
};

/** Several saves: refused when no row applied. A batch with one applied row ran, and its rows say which did not. */
export const savedRows: Refusal<readonly Save[]> = (rows) => {
  const refusals = rows.map(saved);
  return rows.length > 0 && refusals.every((why) => why !== null) ? `no row applied: ${[...new Set(refusals)].slice(0, 3).join("; ")}` : null;
};
/** objects.bulkScoped: rows it did not reach come back as `unprocessed`, to be sent again. */
export const bulk: Refusal<{ results: ReadonlyArray<{ result: Save }>; unprocessed: readonly unknown[] }> = ({ results, unprocessed }) =>
  !results.length && unprocessed.length ? "no row was processed; send them again" : savedRows(results.map((r) => r.result));

/** An import or proposal that names the rows it rejected. */
export const allRejected = (a: { upserted?: number; proposed?: number; unchanged?: number; rejected?: ReadonlyArray<{ reason: string }> }): string | null =>
  a.rejected?.length && !count(a.upserted) && !count(a.proposed) && !count(a.unchanged)
    ? `no row applied: ${[...new Set(a.rejected.map((r) => r.reason))].slice(0, 3).join(", ")}` : null;

/** A run's tally over many rows where none applied and none was found to be already so. */
function noneApplied(tally: Record<string, unknown>): Why {
  if (tally.applied !== 0 || count(tally.unchanged) > 0) return null;
  const [failed, skipped] = [count(tally.failed), count(tally.skipped)];
  if (failed + skipped === 0) return null;
  const why = [tally.error, tally.skipReason].filter((x) => typeof x === "string").join("; ");
  return `no row applied: ${failed} failed, ${skipped} skipped${why ? ` (${why})` : ""}`;
}

/** patchPlanActions.apply. A plan that failed part way says how many rows had applied. */
export const plan: Refusal = (answer) => {
  if (!isObject(answer)) return null;
  if (answer.status !== "failed") {
    if (!isObject(answer.providerResult)) return null;
    // A plan counts the rows that already held their value among the skipped ones: it did nothing wrong only if they all did.
    const { unchanged, skipped, ...tally } = answer.providerResult;
    return noneApplied({ ...tally, skipped: count(skipped) - count(unchanged) });
  }
  const applied = isObject(answer.providerResult) ? count(answer.providerResult.applied) : 0;
  const why = `failed${typeof answer.error === "string" ? `: ${answer.error}` : ""}`;
  return applied > 0 ? `${why} (${applied} already applied)` : why;
};

/**
 * A record method (canon_call): its save's status, then what its own answer in `value` says. A spent lookup limit, no
 * model to run on, a tally with no row applied, or values the fact gate refused is a refusal; a lookup that found nothing did run.
 */
export const method: Refusal<Save & { value?: unknown }> = (answer) => {
  const why = saved(answer);
  if (why || !isObject(answer.value)) return why;
  const { value } = answer;
  if (value.status === "limit_reached") return typeof value.message === "string" ? value.message : "limit reached";
  if (value.connected === false) return "connect ChatGPT under Integrations first";
  return noneApplied(value) ?? (Array.isArray(value.rejected) ? allRejected(value) : null);
};

/** What the caller reads when a write was refused: the function's own answer, with the reason in `refused`. */
export function refusedValue(answer: unknown, why: string): Record<string, unknown> {
  if (isObject(answer)) return { ...answer, refused: why };
  return { ok: false, refused: why, ...(answer === null || answer === undefined || answer === false ? {} : { result: answer }) };
}

/** An argument a tool checks itself, outside its schema and Convex validators. */
export class ToolArgumentError extends Error {
  readonly field: string;
  constructor(field: string, message: string) {
    super(message);
    this.field = field;
  }
}

/**
 * Record actions backed by an object's declared methods (docs/object-contract.md). A highlights or actionBar block lists
 * one as `method.<name>`; the page offers it only when `objects.describe` lists that method on the record's object as a
 * record write the caller's role is allowed, and runs it through `objects.callScoped`, which admits the call again.
 * Pure, so the recipe parser, the record page, the visual editor and the pencil read one rule.
 */

export const METHOD_ACTION_PREFIX = "method.";
const METHOD_ACTION = /^method\.[a-zA-Z][a-zA-Z0-9_]{0,80}$/;
export const METHOD_ACTION_PATTERN = METHOD_ACTION.source;

export type MethodActionId = `method.${string}`;
export const isMethodActionId = (id: string): id is MethodActionId => METHOD_ACTION.test(id);
export const methodNameFromActionId = (id: MethodActionId): string => id.slice(METHOD_ACTION_PREFIX.length);
export const methodActionId = (name: string): MethodActionId => `${METHOD_ACTION_PREFIX}${name}`;

/** A method as `objects.describe` lists it, with the fields a record action reads. `source` is "rule" for a manual automation. */
export type ActionMethod = {
  name: string; label: string; description: string; target: string; kind: string; latency: string; risk: string;
  allowed: boolean; args: Record<string, unknown>; cost?: string; source?: string;
};

/** One argument a method's confirmation asks for: text, a number, yes/no, or one of a list. */
export type MethodArgField = { name: string; label: string; description?: string; type: "string" | "number" | "boolean" | "enum"; options?: string[] };

type Schema = { type?: unknown; const?: unknown; anyOf?: unknown; title?: unknown; description?: unknown };
const asSchema = (value: unknown): Schema => (value && typeof value === "object" ? value as Schema : {});

function fieldOf(name: string, raw: unknown): MethodArgField | null {
  const s = asSchema(raw);
  const label = typeof s.title === "string" ? s.title : name;
  const description = typeof s.description === "string" ? s.description : undefined;
  const base = { name, label, ...(description ? { description } : {}) };
  if (Array.isArray(s.anyOf)) {
    const options = s.anyOf.map((option) => asSchema(option).const);
    return options.length && options.every((o) => typeof o === "string") ? { ...base, type: "enum", options: options as string[] } : null;
  }
  if (s.type === "string" || s.type === "number" || s.type === "boolean") return { ...base, type: s.type };
  return null;
}

/** The required arguments of a method's JSON Schema `args`, or null when one is not a string, number, boolean or choice. */
export function requiredMethodArgs(args: Record<string, unknown>): MethodArgField[] | null {
  const properties = typeof args.properties === "object" && args.properties ? args.properties as Record<string, unknown> : {};
  const required = Array.isArray(args.required) ? args.required.filter((r): r is string => typeof r === "string") : [];
  const fields: MethodArgField[] = [];
  for (const name of required) {
    const field = fieldOf(name, properties[name]);
    if (!field) return null;
    fields.push(field);
  }
  return fields;
}

/**
 * The methods a record page can pin to highlights or an action bar: record writes the caller's role is allowed, whose
 * required arguments a short form can ask for. Anything else (reads, object-wide methods, refused ones, nested
 * arguments) is never offered.
 */
export function pinnableMethods<M extends ActionMethod>(methods: readonly M[] | undefined | null): M[] {
  return (methods ?? []).filter((m) => m.target === "record" && m.kind === "write" && m.allowed === true && requiredMethodArgs(m.args) !== null);
}

/** The pinnable method a `method.<name>` id names on a record, or null: unknown, refused, or the record is archived. */
export function offeredMethod<M extends ActionMethod>(id: MethodActionId, methods: readonly M[] | undefined | null, ctx: { deleted?: unknown }): M | null {
  if (ctx.deleted === true) return null;
  const name = methodNameFromActionId(id);
  return pinnableMethods(methods).find((m) => m.name === name) ?? null;
}

/** Whether running the method first opens a confirmation: it is dangerous, costs something, or needs arguments. */
export function methodNeedsConfirmation(method: ActionMethod): boolean {
  return method.risk === "dangerous" || Boolean(method.cost?.trim()) || (requiredMethodArgs(method.args)?.length ?? 0) > 0;
}

/**
 * What a `done` answer's value says happened, when it carries its own outcome: a run that needs a connected ChatGPT
 * plan (`connected: false`), or a lookup's `status` (found, not_found, already_has_…, limit_reached and its message).
 */
function doneOutcome(label: string, value: unknown): { ok: boolean; message: string; saved: boolean } | null {
  if (!value || typeof value !== "object") return null;
  const v = value as { connected?: unknown; status?: unknown; message?: unknown };
  if (v.connected === false) return { ok: false, message: `${label} needs a connected ChatGPT plan: connect it in Integrations`, saved: false };
  if (typeof v.status !== "string") return null;
  if (v.status === "limit_reached") return { ok: false, message: typeof v.message === "string" ? v.message : `${label}: the lookup limit is reached`, saved: false };
  if (v.status === "unchanged") return { ok: true, message: `${label}: nothing to change`, saved: false };
  if (v.status === "not_found") return { ok: true, message: `${label}: nothing found`, saved: false };
  if (v.status.startsWith("already_has_")) return { ok: true, message: `${label}: already filled in`, saved: false };
  if (v.status === "found") return { ok: true, message: `${label}: found`, saved: true };
  return null;
}

/** How a method's result reads in a toast, and whether it changed the record. */
export function methodResultMessage(label: string, result: { status: string; errors?: Array<{ message: string }>; job?: unknown; value?: unknown }): { ok: boolean; message: string; saved: boolean } {
  switch (result.status) {
    case "applied": return { ok: true, message: `${label}: done`, saved: true };
    case "done": return doneOutcome(label, result.value) ?? { ok: true, message: `${label}: done`, saved: true };
    case "unchanged": return { ok: true, message: `${label}: nothing to change`, saved: false };
    case "started": return { ok: true, message: `${label}: started in the background`, saved: false };
    case "conflict": return { ok: false, message: result.errors?.[0]?.message ?? `${label}: this record changed; reload and try again`, saved: false };
    case "invalid": return { ok: false, message: result.errors?.[0]?.message ?? `${label} could not run`, saved: false };
    default: return { ok: false, message: `${label} could not run`, saved: false };
  }
}

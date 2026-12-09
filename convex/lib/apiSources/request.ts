/**
 * API sources (docs/api-sources.md): an admin points Canon at an HTTP API, and each mapped value of its JSON reply
 * becomes a custom field of a company or person. This file is the pure part: checking a source's request, filling its
 * `{{field}}` placeholders from one record, reading a value at a path of the reply, and writing the evidence a fact
 * carries. No network and no Node imports: Convex queries and mutations import it.
 *
 * Invariants (tests/fullstackgtm.properties.test.ts):
 * - A record's values never change where a request goes: the rendered URL's origin is the template's, whatever they are.
 * - A rendered JSON body still parses, and each placeholder's value lands as a string where it stood.
 * - The auth secret is never in the URL or text a person reads (`display`, evidence), only in the request sent.
 */

export const API_SOURCE_LIMITS = { fields: 20, headers: 10, name: 80, url: 2000, body: 8000, path: 200, text: 2000, label: 80 } as const;

export const API_FIELD_TYPES = ["text", "number", "boolean"] as const;
export type ApiFieldType = (typeof API_FIELD_TYPES)[number];
export type ApiFieldMap = { slug: string; label: string; path: string; type: ApiFieldType };

export type ApiMethod = "GET" | "POST";
export type ApiAuth = { in: "header" | "query"; name: string };
export type ApiRequestSpec = { method: ApiMethod; url: string; body?: string; headers: ReadonlyArray<{ name: string; value: string }>; auth?: ApiAuth };

const PLACEHOLDER = /\{\{\s*([A-Za-z][\w.]*)\s*\}\}/g;
const HEADER_NAME = /^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/;
const PARAM_NAME = /^[A-Za-z0-9_.-]{1,64}$/;
/** A header or query parameter whose name says it holds a credential: it belongs in the source's sealed auth, not in plain text. */
const SECRET_NAME = /(auth|key|token|secret|password|passwd|signature|cookie|session|bearer)/i;
/** Headers Canon sets itself, or that would change how the request travels. */
const RESERVED_HEADERS = new Set(["host", "content-length", "connection", "transfer-encoding", "content-type", "accept", "user-agent", "upgrade", "te", "trailer", "keep-alive", "proxy-connection"]);
const PATH = /^(?:\$\.?)?(?:[A-Za-z0-9_-]+|\[\d{1,6}\])(?:\.[A-Za-z0-9_-]+|\[\d{1,6}\])*$/;

/** The record fields a template names, in order of first use. */
export function placeholders(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(PLACEHOLDER)) if (!out.includes(m[1])) out.push(m[1]);
  return out;
}

/** Every field the request reads from a record. */
export const requestVariables = (spec: ApiRequestSpec): string[] => [...new Set([...placeholders(spec.url), ...placeholders(spec.body ?? "")])];

const fill = (text: string, value: (name: string) => string) => text.replace(PLACEHOLDER, (_, name: string) => value(name));

/** The template's origin, or null when it is not an https URL whose origin is written out before any placeholder. */
export function fixedOrigin(template: string): string | null {
  const first = template.search(/\{\{/);
  let a: URL, b: URL;
  try {
    a = new URL(fill(template, () => "a"));
    b = new URL(fill(template, () => "b%2F..%2Fz"));
  } catch {
    return null;
  }
  if (a.protocol !== "https:" || a.origin !== b.origin || a.username || a.password) return null;
  // The origin must stand in the text itself, followed by a path, query or nothing, never a placeholder in it.
  if (!template.toLowerCase().startsWith(a.origin.toLowerCase())) return null;
  const after = template.slice(a.origin.length);
  if (first !== -1 && first < a.origin.length) return null;
  if (after !== "" && !/^[/?]/.test(after)) return null;
  return a.origin;
}

/** What is wrong with a source's request, or null. `known`: the record fields a placeholder may name. */
export function requestProblem(spec: ApiRequestSpec, known: ReadonlySet<string>): string | null {
  if (spec.method !== "GET" && spec.method !== "POST") return "The method must be GET or POST.";
  const url = spec.url.trim();
  if (!url) return "Enter the API's URL.";
  if (url.length > API_SOURCE_LIMITS.url) return `The URL is longer than ${API_SOURCE_LIMITS.url} characters.`;
  if (!fixedOrigin(url)) return "The URL must start with https:// and a fixed host. Placeholders can go in its path or query, not its host.";
  const parsed = new URL(fill(url, () => "x"));
  for (const name of parsed.searchParams.keys()) {
    if (SECRET_NAME.test(name)) return `The query parameter "${name}" looks like a credential. Put it in Authentication instead, where it is stored encrypted.`;
  }
  if (parsed.hash) return "The URL can't have a #fragment.";
  if (spec.body !== undefined && spec.body.trim() !== "") {
    if (spec.method !== "POST") return "Only a POST request has a body.";
    if (spec.body.length > API_SOURCE_LIMITS.body) return `The body is longer than ${API_SOURCE_LIMITS.body} characters.`;
    try {
      JSON.parse(fill(spec.body, () => "x"));
    } catch {
      return "The body must be JSON, with each {{placeholder}} inside a quoted string.";
    }
    if (!bodyPlaceholdersQuoted(spec.body)) return "Put each {{placeholder}} in the body inside a quoted string.";
  }
  if (spec.headers.length > API_SOURCE_LIMITS.headers) return `A source sends at most ${API_SOURCE_LIMITS.headers} headers.`;
  const seen = new Set<string>();
  for (const h of spec.headers) {
    const name = h.name.trim();
    if (!HEADER_NAME.test(name)) return `"${h.name}" is not a header name.`;
    const lower = name.toLowerCase();
    if (RESERVED_HEADERS.has(lower)) return `Canon sets the ${name} header itself.`;
    if (SECRET_NAME.test(lower)) return `The header "${name}" looks like a credential. Put it in Authentication instead, where it is stored encrypted.`;
    if (seen.has(lower)) return `The header ${name} is there twice.`;
    seen.add(lower);
    if (/[\r\n]/.test(h.value) || h.value.length > 500) return `The ${name} header's value must be one line of at most 500 characters.`;
    if (placeholders(h.value).length) return "Header values are fixed: a placeholder can go in the URL or the body.";
  }
  if (spec.auth) {
    const name = spec.auth.name.trim();
    if (spec.auth.in === "header" ? !HEADER_NAME.test(name) || RESERVED_HEADERS.has(name.toLowerCase()) : !PARAM_NAME.test(name)) return `"${spec.auth.name}" can't carry the credential.`;
    if (spec.auth.in === "header" && seen.has(name.toLowerCase())) return `The header ${name} is already set above.`;
    if (spec.auth.in === "query" && parsed.searchParams.has(name)) return `The URL already sets ${name}.`;
  }
  const unknown = requestVariables(spec).filter((v) => !known.has(v));
  if (unknown.length) return `Unknown field${unknown.length === 1 ? "" : "s"} in a placeholder: ${unknown.join(", ")}.`;
  return null;
}

/** Every placeholder of a JSON template sits inside a string literal. */
function bodyPlaceholdersQuoted(body: string): boolean {
  let inString = false;
  for (let i = 0; i < body.length; i++) {
    const c = body[i];
    if (inString && c === "\\") { i++; continue; }
    if (c === '"') { inString = !inString; continue; }
    if (!inString && body.startsWith("{{", i)) return false;
  }
  return true;
}

export type RenderedRequest = {
  method: ApiMethod;
  url: string;
  headers: Record<string, string>;
  body?: string;
  /** The URL as people read it: the auth parameter left out. */
  display: string;
};

/**
 * The request for one record, or the fields it needs that the record has no value for. Values are URL-encoded in the
 * URL and JSON-escaped in the body, so a value can only ever stand where its placeholder stood.
 */
export function renderRequest(spec: ApiRequestSpec, vars: Readonly<Record<string, string>>, secret?: string): RenderedRequest | { missing: string[] } {
  const missing = requestVariables(spec).filter((v) => !vars[v]?.trim());
  if (missing.length) return { missing };
  const display = fill(spec.url.trim(), (name) => encodeURIComponent(vars[name].trim()));
  const url = new URL(display);
  if (spec.auth?.in === "query" && secret !== undefined) url.searchParams.set(spec.auth.name.trim(), secret);
  const headers: Record<string, string> = { accept: "application/json", "user-agent": "CanonCRM API source" };
  for (const h of spec.headers) headers[h.name.trim()] = h.value;
  if (spec.auth?.in === "header" && secret !== undefined) headers[spec.auth.name.trim()] = secret;
  const body = spec.method === "POST" && spec.body?.trim() ? fill(spec.body, (name) => JSON.stringify(vars[name].trim()).slice(1, -1)) : undefined;
  if (body !== undefined) headers["content-type"] = "application/json";
  return { method: spec.method, url: url.toString(), headers, ...(body !== undefined ? { body } : {}), display };
}

/** Whether `path` reads a value out of a JSON reply: `data.company.employees`, `items[0].name`, optionally after `$.`. */
export const isValuePath = (path: string) => path.length <= API_SOURCE_LIMITS.path && PATH.test(path.trim());

function pathSegments(path: string): Array<string | number> {
  const out: Array<string | number> = [];
  for (const m of path.trim().replace(/^\$\.?/, "").matchAll(/([A-Za-z0-9_-]+)|\[(\d+)\]/g)) out.push(m[2] !== undefined ? Number(m[2]) : m[1]);
  return out;
}

/** The value at `path` in a JSON reply, or undefined when nothing is there. Reads own properties only. */
export function readPath(json: unknown, path: string): unknown {
  let at: unknown = json;
  for (const seg of pathSegments(path)) {
    if (typeof seg === "number") {
      if (!Array.isArray(at) || seg >= at.length) return undefined;
      at = at[seg];
    } else {
      if (at === null || typeof at !== "object" || Array.isArray(at) || !Object.hasOwn(at, seg)) return undefined;
      at = (at as Record<string, unknown>)[seg];
    }
  }
  return at;
}

export type Coerced = { ok: true; value: string | number | boolean } | { ok: false; reason: string };

/** A reply's value as the field's type, or why it can't be one. Null and missing values are not written. */
export function coerceValue(raw: unknown, type: ApiFieldType): Coerced {
  if (raw === undefined) return { ok: false, reason: "not in the reply" };
  if (raw === null) return { ok: false, reason: "empty" };
  if (type === "number") {
    if (typeof raw === "number") return Number.isFinite(raw) ? { ok: true, value: raw } : { ok: false, reason: "not a number" };
    if (typeof raw === "string" && /^\s*-?[\d,]*\.?\d+\s*$/.test(raw)) {
      const n = Number(raw.replace(/[,\s]/g, ""));
      if (Number.isFinite(n)) return { ok: true, value: n };
    }
    return { ok: false, reason: "not a number" };
  }
  if (type === "boolean") {
    if (typeof raw === "boolean") return { ok: true, value: raw };
    const s = String(raw).trim().toLowerCase();
    if (["true", "yes", "1"].includes(s)) return { ok: true, value: true };
    if (["false", "no", "0"].includes(s)) return { ok: true, value: false };
    return { ok: false, reason: "not true or false" };
  }
  const scalar = (x: unknown) => typeof x === "string" || typeof x === "number" || typeof x === "boolean";
  let text: string;
  if (scalar(raw)) text = String(raw);
  else if (Array.isArray(raw) && raw.every(scalar)) text = raw.map(String).join(", ");
  else return { ok: false, reason: "a list or object, not a value" };
  text = text.trim();
  if (!text) return { ok: false, reason: "empty" };
  return { ok: true, value: text.slice(0, API_SOURCE_LIMITS.text) };
}

/** The evidence a fact from a source carries: the request (without its credential), where in the reply, and what was there. */
export function evidenceOf(source: string, request: Pick<RenderedRequest, "method" | "display">, path: string, raw: unknown): string {
  const shown = JSON.stringify(raw) ?? String(raw);
  return `API source "${source}": ${request.method} ${request.display} returned ${path.trim()} = ${shown.length > 300 ? `${shown.slice(0, 300)}…` : shown}`;
}

/**
 * A record's values by the names a placeholder uses: its field api names (`domain`, `custom.region`), `id` and
 * `title`. A list (emails, phones) gives its first entry; empty values are left out.
 */
export function recordVariables(
  row: { id: string; title: string; values: Readonly<Record<string, unknown>> },
  fields: ReadonlyArray<{ apiName: string; fieldId: string }>,
): Record<string, string> {
  const out: Record<string, string> = { id: row.id };
  if (row.title.trim()) out.title = row.title;
  for (const f of fields) {
    let v = row.values[f.fieldId];
    if (Array.isArray(v)) v = v[0];
    if (typeof v === "string" ? v.trim() : typeof v === "number" || typeof v === "boolean") out[f.apiName] = String(v);
  }
  return out;
}

/**
 * Mask the credential wherever an API echoes it: in a transport error, an error body, or a reply that Try it shows and
 * values and evidence are read from. The callers of a source may not read its credential. Both the raw and the
 * URL-encoded forms are masked; a credential shorter than four characters is left alone rather than masking every
 * short match.
 */
export function redactSecret(text: string, secret: string | undefined): string {
  if (!secret || secret.length < 4) return text;
  let out = text;
  for (const form of new Set([secret, encodeURIComponent(secret)])) out = out.split(form).join("••••");
  return out;
}

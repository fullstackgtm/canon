/**
 * Checks for values that become links or routes. They run in the browser and in Convex's default runtime, so they
 * use only the WHATWG URL parser. src/lib/safeUrl.ts re-exports them for the app.
 */

/**
 * The href of a stored or imported web address, or null when opening it is unsafe: it must parse as an absolute
 * http or https URL and carry no user name or password. A `javascript:` or `data:` value never becomes a link.
 */
export function safeHttpUrl(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const value = raw.trim();
  if (!value) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    if (url.username || url.password || !url.hostname) return null;
    return url.href;
  } catch {
    return null;
  }
}

/** `https://<host>` for a bare domain such as `acme.com`, or null when the value is not one hostname. */
export function safeDomainUrl(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const host = raw.trim().replace(/\.$/, "");
  if (!/^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:[a-z]{2,63}|xn--[a-z0-9-]{1,59})$/i.test(host)) return null;
  return safeHttpUrl(`https://${host}`);
}

/**
 * The value when it is a path on this site (`/dashboard/...`), or null. A protocol-relative `//evil.com`, a
 * backslash form browsers read as one (`/\evil.com`), a scheme, or control characters are all rejected, so the
 * result never leaves the origin.
 */
export function safeInternalPath(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  if (!/^\/(?![/\\])/.test(raw)) return null;
  if (/[\\\u0000-\u001f\u007f]/.test(raw)) return null;
  return raw;
}

/** decodeURIComponent that returns the raw text instead of throwing on a malformed `%` sequence. */
export function safeDecode(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

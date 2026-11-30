// GENERATED from engine/src/portable/domain.ts by scripts/sync-object-core.ts. Edit the source, then rerun the script.
/**
 * A company domain from a domain or URL: trimmed, lowercased, without the http(s) scheme, a leading `www.` or anything
 * from the first `/` on ("  https://www.Acme.com/about" -> "acme.com"); "" for blank input. It does not validate the
 * host or drop ports. Pure and free of Node imports. Callers with deliberately different rules keep their own
 * (engine/src/merge.ts and accountHierarchy/normalize.ts also cut at `?` and `#`; enrich.ts requires a dot).
 */
export function bareDomain(value: string | null | undefined): string {
  return String(value ?? "").trim().toLowerCase().replace(/^https?:\/\//, "").replace(/^www\./, "").replace(/\/.*$/, "");
}

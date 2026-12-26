// GENERATED from convex/lib/objects/companyName.ts by scripts/sync-object-core.ts. Edit the source, then rerun the script.
/** A company's name as people compare it. Its own file: the Add screen loads it without the rest of the duplicate rules. */

const SUFFIX = /\s(inc|incorporated|llc|ltd|limited|corp|corporation|co|company|gmbh|plc|sa|bv|ag|pty|lp|llp)$/;

/** A company name as people compare it: case, punctuation and a trailing legal suffix aside. */
export function nameKey(name: string | null | undefined): string {
  let n = (name ?? "").toLowerCase().replace(/&/g, " and ").replace(/[^\p{L}\p{N}\s]/gu, " ").replace(/\s+/g, " ").trim();
  for (let i = 0; i < 2 && SUFFIX.test(n); i++) n = n.replace(SUFFIX, "");
  return n;
}

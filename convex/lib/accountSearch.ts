/** Whether an account search finds a company: its name or domain holds the words, as the record service reads them (ops.ts whereFor). */
export function accountFound(row: { name?: string | null; domain?: string | null }, q: string): boolean {
  const words = q.toLowerCase();
  return (row.name ?? "").toLowerCase().includes(words) || (row.domain ?? "").toLowerCase().includes(words);
}

/** Letters the record service and JavaScript lower to different ones: the service answers for names that have them. */
const LOWERED_APART = /[İΣσς]/;

/**
 * What a search lists, from the page of a shorter search it continues, when that page holds everything that one found.
 * Undefined when no such page is held, or when nothing in it matches: only the server says that nothing does.
 */
export function narrowed<R extends { name?: string | null; domain?: string | null }, P extends { rows: R[]; total: number; nextCursor: string | null }>(q: string, held: (q: string) => P | undefined): P | undefined {
  for (let end = q.length - 1; end >= 0; end--) {
    const page = held(q.slice(0, end));
    if (!page || page.nextCursor !== null) continue;
    if (page.rows.some((row) => LOWERED_APART.test(row.name ?? ""))) return undefined;
    const rows = page.rows.filter((row) => accountFound(row, q));
    return rows.length ? { ...page, rows, total: rows.length } : undefined;
  }
  return undefined;
}

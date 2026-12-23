/** The words a pairing shows: one line, no invisible characters, 120 at most. The CLI prints what the server stores. */
export function cleanLabel(raw: string): string {
  const clean = raw.normalize("NFKC").replace(/[\s\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}]+/gu, " ").trim();
  return Array.from(clean).slice(0, 120).join("").trimEnd();
}

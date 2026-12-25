/**
 * Calls someone brought in themselves: a transcript or notes pasted or dropped (convex/callImportActions.ts), beside
 * the ones a notetaker synced. They are the person's own text, so it goes to nobody's AI plan but theirs.
 *
 * Pure: no database access, no Node-only imports.
 */
type Held = { ownerId?: string | null; sourceMetadata?: unknown };

const metadataOf = (call: Held) => (call.sourceMetadata && typeof call.sourceMetadata === "object" ? (call.sourceMetadata as Record<string, unknown>) : {});

/** Whether a member brought this call in as text. */
export const isBroughtIn = (call: Held): boolean => metadataOf(call).broughtIn === true;

/** Whether `userId`'s AI plan may be sent this call's words: a call a teammate brought in runs on that teammate's alone. */
export const readableOnPlanOf = (call: Held, userId: string | null | undefined): boolean =>
  !isBroughtIn(call) || (Boolean(userId) && call.ownerId === userId);

/**
 * What a call's meeting says of it: the notetaker's summary and the way back to it. The words someone brought in stay
 * on the call alone, where `readableOnPlanOf` holds and taking the call out takes them all.
 */
export function callNotes(call: Held): string {
  if (isBroughtIn(call)) return "";
  const m = metadataOf(call);
  return [typeof m.summary === "string" ? m.summary : null, typeof m.webUrl === "string" ? `Granola note: ${m.webUrl}` : null].filter(Boolean).join("\n\n").slice(0, 20_000);
}

/** Where Canon is with reading a call for its person: `no_plan` when they have no AI plan to read it with. */
export type Reading = "reading" | "read" | "no_plan" | "failed";
/** A read still going after this has died: the person can start it again. */
const READING_STALE_MS = 10 * 60_000;

export function readingOf(call: Held, now: number): Reading | null {
  const r = metadataOf(call).reading as { status?: Reading; at?: number } | undefined;
  if (!r?.status) return null;
  return r.status === "reading" && now - (r.at ?? 0) > READING_STALE_MS ? "failed" : r.status;
}

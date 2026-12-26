/**
 * The calls in Home's Today (lib/homeOrder.ts puts them among the rest of the day): open deals in the order to call them, each with the workspace's own facts as the reason.
 * Pure. convex/callList.ts reads the facts, src/app/dashboard/home/today-rows.tsx says them.
 *
 * The order is one a person can check by eye: a follow-up that is due, then a note that asks for a call, then the
 * largest value weighted by its stage. After those come deals already handled (contacted today or yesterday, or with a
 * follow-up or a meeting planned), then rows with no number to call, in the same order, and numbers on the do-not-call list. Nothing is inferred: a deal with no facts says so.
 *
 * What is read about a row never moves it up, so among equal rows the ones nobody has called come before those called
 * long ago, and a reader that has read the first rows in full knows no other row belongs before them.
 */

/** Why a deal is where it is. */
export type CallReason = "due" | "asked" | "value" | "none" | "handled" | "blocked";
/** Someone just dealt with, with something planned, or on the do-not-call list is nothing to do. */
export const waits = (row: { reason: string }) => row.reason !== "handled" && row.reason !== "blocked";
const ORDER: Record<CallReason, number> = { due: 0, asked: 1, value: 2, none: 3, handled: 4, blocked: 5 };

export type CallFacts = {
  id: string;
  amount: number | null;
  currency: string | null;
  /** A fraction, from the deal's stage. */
  probability: number | null;
  /** The deal's notes, newest intent first, each with when it was written. */
  notes: ReadonlyArray<{ text: string; at: number | null }>;
  /** The soonest open task on the deal. */
  task: { id: string; subject: string; dueDate: string | null } | null;
  /** The latest call, meeting, email or message with the buyer, or when the caller dealt with them on Home. */
  lastContactAt: number | null;
  /** Only the day of it is known, not whether a note of that day came after. */
  lastContactDay?: boolean;
  /** The next meeting planned with the buyer. */
  meetingAt: number | null;
  /** The latest call that reached nobody. */
  triedAt: number | null;
  /** Nobody on it, nor its company, has a number: known once the row is read in full. */
  noNumber: boolean;
  doNotCall: boolean;
  /** When a lead was made (YYYY-MM-DD): the newest is called first, where nothing else tells two apart. */
  madeOn?: string | null;
};

export type RankedCall<T> = T & { reason: CallReason; /** The words that decided it, as written, else the newest note. */ quote: string | null };

const DAY = 86_400_000;
/** How long someone who was in touch, or whom the caller dealt with, is left alone. */
export const HANDLED_MS = 2 * DAY;
/** The first due day (YYYY-MM-DD) that still counts: a task due longer ago was left, not planned, as a CRM's are by the hundred. */
export const overdueFrom = (now: number) => new Date(now - 90 * DAY).toISOString().slice(0, 10);

const WEEKDAY = "(?:mon|tues|wednes|thurs|fri|satur|sun)day";
/** Words that ask for a call or put a time on one. */
const ASKS = [
  /\b(?:wants?|wanted|asked for|asks for|asking for|needs?|requested|requests|expects?|expecting|waiting for|would like|prefers?)\s+(?:(?:a|an|the|to|our|us|you|me|another|quick|short|phone|follow-up|intro|have|get|on|\d+[- ]?min(?:ute)?s?)\s+)*(?:call|callback|phone call|talk|speak|ring)\b/i,
  /^(?:please\s+|pls\s+)?(?:call|ring|phone)\s+(?!(?:went|was|is|ended|got|notes?|summary|log|with|went)\b)\w+/i,
  /\bcall (?:me|him|her|them|back)\b/i,
  new RegExp(`\\b(?:call|ring|phone|reply|answer|decide|decision|follow up|get back to \\w+)\\b.*\\b(?:asap|today|tomorrow|(?:before|by|on|this|next) (?:${WEEKDAY}|week|month|end of))\\b`, "i"),
];
/** Words that turn those round, or say the call already happened. A miss here only costs the row its place: the note is shown either way. */
const DENIES = /\b(?:no|not|never|don'?t|doesn'?t|didn'?t|won'?t|can'?t|without|stop|stopped|cancel\w*|declined|refused|unsubscribe\w*|until|after|called|spoke|talked|rang|already|had|was|were)\b/i;

/** Words that rule a call out wherever they stand in a note. */
const FORBIDS = /\b(?:do not|don'?t|never|stop) (?:call|calling|phone|phoning|ring|contact|contacting)\b/i;

/** The sentence of a note that asks for a call, as written, or null. */
export function asksForCall(note: string): string | null {
  if (FORBIDS.test(note.replace(/’/g, "'"))) return null;
  for (const raw of note.split(/(?<=[.!?;])\s+|\n+/)) {
    const sentence = raw.trim();
    if (sentence && !DENIES.test(sentence.replace(/’/g, "'")) && ASKS.some((ask) => ask.test(sentence))) return sentence;
  }
  return null;
}

const hasFacts = (c: CallFacts) => c.amount !== null || c.notes.length > 0 || c.task !== null;

function reasonOf(c: CallFacts, today: string, now: number): { reason: CallReason; quote: string | null } {
  const newest = c.notes[0]?.text ?? null;
  if (c.doNotCall) return { reason: "blocked", quote: newest };
  if (c.task?.dueDate && c.task.dueDate <= today) return { reason: "due", quote: newest };
  // A note asks until someone has been in touch since it was written; one written after the last contact still asks.
  const since = c.lastContactAt !== null && c.lastContactDay ? Math.floor(c.lastContactAt / DAY) * DAY : c.lastContactAt;
  const asking = c.notes.find((n) => !(since !== null && n.at !== null && since >= n.at) && asksForCall(n.text) !== null);
  const asked = asking ? asksForCall(asking.text) : null;
  const recent = c.lastContactAt !== null && now - c.lastContactAt < HANDLED_MS;
  if (c.task?.dueDate || c.meetingAt !== null || (recent && !(asking && asking.at !== null))) return { reason: "handled", quote: asked ?? newest };
  if (asked) return { reason: "asked", quote: asked };
  return { reason: hasFacts(c) || c.lastContactAt !== null ? "value" : "none", quote: newest };
}

/** The deals in the order to call them. Amounts of different currencies are not compared: the currency most deals use goes first. */
export function rankCalls<T extends CallFacts>(deals: readonly T[], today: string, now: number): RankedCall<T>[] {
  const uses = new Map<string, number>();
  for (const d of deals) if (d.amount && d.currency) uses.set(d.currency, (uses.get(d.currency) ?? 0) + 1);
  const currencyRank = new Map([...uses].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([c], i) => [c, i]));
  // A deal with no amount comes after every deal that has one.
  const group = (d: T) => (d.amount && d.currency ? currencyRank.get(d.currency)! : currencyRank.size);
  // A stage with no probability counts as the least likely.
  const value = (d: T) => (d.amount ?? 0) * Math.max(d.probability ?? 0, 0.01);
  // Having been contacted is something to show, not a reason to come before someone who never was.
  const place = (d: RankedCall<T>) => {
    const at = ORDER[d.reason === "value" && !hasFacts(d) ? "none" : d.reason];
    return d.noNumber && at < ORDER.blocked ? ORDER.handled + (at + 1) / 10 : at;
  };
  const lastTry = (d: T) => Math.max(d.lastContactAt ?? 0, d.triedAt ?? 0);
  return deals.map((d) => ({ ...d, ...reasonOf(d, today, now) })).sort((a, b) =>
    place(a) - place(b)
    || (a.reason === "due" ? a.task!.dueDate!.localeCompare(b.task!.dueDate!) : 0)
    || group(a) - group(b) || value(b) - value(a)
    // Then whoever nobody has called or written to, then the longest since anyone did, reached or not.
    || lastTry(a) - lastTry(b) || (b.madeOn ?? "").localeCompare(a.madeOn ?? "") || a.id.localeCompare(b.id));
}

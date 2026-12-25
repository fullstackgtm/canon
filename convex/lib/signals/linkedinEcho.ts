/**
 * LinkedIn messages that are on a person's log twice, because conversation intake read one that is there already.
 * Decided when the log is read, so either line may land first. Pure.
 */

/** The same message is dated about when it was sent, whoever wrote it down. */
export const SAME_SEND_MS = 3_600_000;

type Line = { observedAt: number; occurredAt?: number; body: { type: string; key?: string; event?: unknown } };
type Event = { kind?: string; direction?: string; userId?: string; messageId?: string };

/**
 * Intake's lines of messages a cadence sent (it kept LinkedIn's id of each), or that the same member said they sent
 * themselves about then: each of those is one message at most, the nearest in time. And the member's word that the person
 * answered, once intake has read that answer: one that came after their last own message and before they said so.
 */
export function linkedinEchoes<L extends Line>(log: readonly L[]): ReadonlySet<L> {
  const cadence = new Set<string>();
  const own: Array<{ at: number; userId?: string }> = [];
  const read: Array<{ line: L; at: number; userId?: string }> = [];
  const answers: Array<{ line: L; at: number; userId?: string }> = [];
  const replies: Array<{ at: number; userId?: string }> = [];
  const echoes = new Set<L>();
  for (const line of log) {
    if (line.body.type !== "linkedin" || !line.body.event || typeof line.body.event !== "object") continue;
    const event = line.body.event as Event;
    const at = line.occurredAt ?? line.observedAt;
    if (event.kind === "message_sent" && event.messageId) cadence.add(event.messageId);
    else if (event.kind === "sent") own.push({ at, userId: event.userId });
    else if (event.kind === "answered") answers.push({ line, at, userId: event.userId });
    else if (event.kind === "message" && event.direction === "out") read.push({ line, at, userId: event.userId });
    else if (event.kind === "message") replies.push({ at, userId: event.userId });
  }
  for (const { line } of read) if (cadence.has((line.body.key ?? "").slice("linkedin:msg:".length))) echoes.add(line);
  const pairs = own.flatMap((said) => read.flatMap((r) => {
    const apart = Math.abs(r.at - said.at);
    return !echoes.has(r.line) && r.userId !== undefined && r.userId === said.userId && apart < SAME_SEND_MS ? [{ said, line: r.line, at: r.at, apart }] : [];
  })).sort((a, b) => a.apart - b.apart || a.said.at - b.said.at || a.at - b.at);
  const matched = new Set<object>();
  for (const { said, line } of pairs) {
    if (matched.has(said) || echoes.has(line)) continue;
    matched.add(said);
    echoes.add(line);
  }
  for (const { line, at, userId } of answers) {
    const since = own.reduce((last, said) => (said.userId === userId && said.at <= at ? Math.max(last, said.at) : last), -Infinity);
    if (userId !== undefined && replies.some((r) => r.userId === userId && r.at >= since && r.at <= at)) echoes.add(line);
  }
  return echoes;
}

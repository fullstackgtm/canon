/**
 * Whether an email or LinkedIn message a member sent by hand is still unanswered, from what the person's log says since
 * (docs/gmail-sending.md, "No reply"). Pure: no database access, no Node-only imports.
 */
import { touchesFromLog } from "../plays/model.ts";
import type { DayOrder } from "../region.ts";
import { autoReplyOf, deadByStatus, type AutoReply, type ReplyClass } from "./replies.ts";
import { linkedinEchoes, SAME_SEND_MS } from "../signals/linkedinEcho.ts";
import type { Observation } from "../signals/observations.ts";

/** Days without a reply before Home brings a person up, and how long putting them off lasts. */
export const SILENT_DAYS = 3;
/** The same email, logged again by a CRM or an inbox Canon reads, is dated about when it was sent. */
export const SAME_EMAIL_MS = SAME_SEND_MS;

/** Mail is dated by its sender's clock, often to the whole second, so an answer can be dated just before the email. */
const CLOCK_SLACK_MS = 60_000;

/** `at` is when it happened, `loggedAt` when Canon wrote it down. */
export type Logged = { at: number; loggedAt: number; body: Observation; /** What `loggedAway` says of it, asked where its text still is. */ away: AutoReply | null };
/**
 * An out-of-office among the emails a CRM or conversation intake logged, which don't say what came in. Intake's line
 * holds no text, so the inbox that received the email tells it. `order`: how the workspace writes 11/01 (lib/region.ts dayOrder).
 */
export function loggedAway(body: Observation, at: number, order: DayOrder | null): AutoReply | null {
  const event = body.type === "email" ? body.event : null;
  if (!event || (event.kind !== "message" && event.kind !== "logged") || !event.direction.startsWith("in")) return null;
  if (event.kind === "message" && event.returnOn) return { returnOn: event.returnOn };
  return autoReplyOf(event.subject, event.kind === "logged" ? event.body : "", at, order);
}

/** Stops that no longer count: these messages, by their key on the log, and all before `at`. */
export type FreedStops = { at: number; keys: ReadonlySet<string> };

export type Silence = {
  /** They wrote back since the email. An out-of-office is not an answer. */
  answered: boolean;
  /** Someone wrote to them since, or they reached out in another way. */
  touched: boolean;
  /** What their latest reply since the email says, where Canon could read it. */
  said: ReplyClass | null;
  /** Their last reply Canon could read asked not to be written to, or not now. */
  refused: boolean;
  /** The address the email went to failed: it can't receive mail. */
  failed: boolean;
  /** Their mail system turned this one email away, for a full mailbox or a policy, say, or nothing proved that its address is dead. */
  returned: boolean;
  /** The day (YYYY-MM-DD) their auto-reply says they are back. */
  backOn: string | null;
};

/**
 * What a person's log says about one email to them. `told` is the class of each reply a teammate or the member was told
 * of, which the log lacks when conversation intake logged that reply first. `freed`: the
 * unsubscribes that no longer count (suppressions/store.ts freedStops). Pure.
 */
export function readSilence(log: readonly Logged[], email: { key: string; at: number; subject: string; userId: string; /** "" where it isn't known. */ to?: string; /** When the follow-ups planned after it ended: what was sent up to then is part of the silence. */ endedAt?: number; /** When they started: an answer since then is an answer to them. */ startedAt?: number }, told: ReadonlyArray<{ at: number; class: ReplyClass }> = [], freed: FreedStops = { at: 0, keys: new Set() }): Silence {
  const out: Silence = { answered: false, touched: false, said: null, refused: false, failed: false, returned: false, backOn: null };
  const said = [...told];
  const from = Math.min(email.startedAt ?? email.at, email.at);
  // A colleague's inbox holds only their own email.
  const same = (event: Extract<Observation, { type: "email" }>["event"] | null, at: number) => event !== null && event.kind !== "sent" &&
    !(event.kind === "message" && event.userId !== email.userId) && event.subject === email.subject && at - email.at < SAME_EMAIL_MS;
  // A LinkedIn message the member said they sent, read from their linked account too, is not another one.
  const echoes = linkedinEchoes(log.map(({ at, body }) => ({ observedAt: at, body })));
  const echoed = new Set([...echoes].map((line) => line.body));
  for (const { at, loggedAt, body, away } of log) {
    const event = body.type === "email" ? body.event : null;
    if (event?.kind === "received") {
      const since = loggedAt >= email.at && at >= email.at - CLOCK_SLACK_MS;
      const kind = event.reply ?? "reply";
      if (kind === "reply") {
        if (event.class && !(event.class === "unsubscribe" && freed.keys.has(body.key))) said.push({ at, class: event.class });
        if (loggedAt >= from && at >= from - CLOCK_SLACK_MS) out.answered = true;
      } else if (since && kind === "bounce") {
        // A late notice about an address they had before says nothing about this email.
        if (event.bounced && email.to && event.bounced.toLowerCase() !== email.to.toLowerCase()) continue;
        // Until 2026-12-25 every 5.x.x was logged as hard, a full mailbox too: its status still tells them apart.
        if (event.hardBounce && deadByStatus(event.bounceStatus) !== false) out.failed = true;
        else if (event.hardBounce || event.bounceStatus?.startsWith("5")) out.returned = true;
      } else if (since && kind === "auto_reply" && event.returnOn && event.returnOn > (out.backOn ?? "")) out.backOn = event.returnOn;
      continue;
    }
    if (at < from || body.key === email.key || echoed.has(body)) continue;
    if (away) {
      if (away.returnOn > (out.backOn ?? "")) out.backOn = away.returnOn;
      continue;
    }
    for (const touch of touchesFromLog(null, [{ observedAt: at, body }])) {
      if (touch.direction === "in") out.answered = true;
      else if (!same(event, at) && at >= email.at && at > (email.endedAt ?? 0)) out.touched = true;
    }
  }
  const stands = said.filter((s) => s.class !== "unsubscribe" || s.at > freed.at);
  const latest = stands.reduce<(typeof said)[number] | null>((a, b) => (a && a.at >= b.at ? a : b), null);
  if (latest && latest.at >= from - CLOCK_SLACK_MS) out.said = latest.class;
  // An unsubscribe holds whatever they said after it.
  out.refused = stands.some((s) => s.class === "unsubscribe") || (latest !== null && latest.class !== "interested");
  return out;
}

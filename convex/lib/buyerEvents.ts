/**
 * Tells the modules that ask what a buyer did (docs/connector-feeds.md, "What buyers do"): they answered, asked to be
 * left alone, their address failed, they joined an open deal, or a member emailed them. Core writes it once to a
 * workspace feed, whichever mailbox saw it, and names no module. An item holds no text and names no mailbox, so a
 * module that shows it says no more than that it happened.
 */
import type { Doc, Id } from "../_generated/dataModel";
import { internal } from "../_generated/api";
import type { MutationCtx } from "../_generated/server";
import { BUYER_EVENTS, buyers, type BuyerEventKind } from "./connectors/buyers.ts";
import { canonLink, feedIsRead, putFeedItem } from "./connectors/feeds";
import { contactNames, currentContact } from "../dealCommittee";
import { loggedAway } from "./email/silence";
import type { DayOrder } from "./region";
import type { PlannedObservation } from "./signals/observations";

type Org = Id<"organizations">;
export type BuyerEvent = { kind: BuyerEventKind; /** What names it: the same thing heard twice is one event. */ ref: string; at: number; returnOn?: string; member?: string; /** An `unsubscribe` from this way alone. */ channel?: "voice" | "linkedin" };

/** What an email that landed in a linked mailbox says its sender did. A bounce counts for the address that failed: the caller asks whether the member has written elsewhere since. */
export const receivedEvent = (e: { reply?: "reply" | "auto_reply" | "bounce"; class?: string; returnOn?: string; hardBounce?: boolean }): Pick<BuyerEvent, "kind" | "returnOn"> | null =>
  e.reply === "auto_reply" ? { kind: "auto_reply", ...(e.returnOn ? { returnOn: e.returnOn } : {}) }
  : e.reply === "bounce" ? (e.hardBounce ? { kind: "bounce" } : null)
  : { kind: e.class === "unsubscribe" ? "unsubscribe" : "reply" };

/** Older than this it can stop nothing that still runs: a mailbox or a CRM read for the first time says a lot of it. */
export const RECENT_MS = 90 * 86_400_000;

/**
 * Tell of one person, unless no installed module reads the feed. Written a moment later on its own: the whole workspace
 * shares one feed, and logging an email must not wait for it or fail with it.
 */
export async function tellBuyerEvents(ctx: MutationCtx, orgId: Org, person: string, events: readonly BuyerEvent[]): Promise<void> {
  const recent = events.filter((e) => e.at > Date.now() - RECENT_MS);
  if (recent.length && await feedIsRead(ctx, orgId, BUYER_EVENTS)) await ctx.scheduler.runAfter(0, internal.buyerEvents.tell, { orgId, people: [person], events: recent });
}

/** Write what `tellBuyerEvents` was told, under each id the person had before a merge too: a module's docs keep the one they were made with. */
export async function writeBuyerEvents(ctx: MutationCtx, orgId: Org, person: string, events: readonly BuyerEvent[], wake = true): Promise<void> {
  const now = Date.now();
  const link = await canonLink(ctx, orgId, buyers.id);
  for (const id of await contactNames(ctx, orgId, await currentContact(ctx, orgId, person) ?? person)) {
    for (const { ref, at, ...e } of events) await putFeedItem(ctx, link, BUYER_EVENTS, { id: `${e.kind}:${id}:${ref}`, data: { person: id, ...e, at: Math.min(at, now) } }, wake);
  }
}

/**
 * What a line of a person's log says they did, or a member did to them. An email that landed in a linked mailbox is not
 * read from here: only the code that received it knows an out-of-office from an answer (emailAccounts.ts logReceived).
 * `order`: how the workspace writes 11/01 (lib/region.ts dayOrder).
 */
export function buyerEventOf({ body, observedAt, occurredAt }: PlannedObservation, order: DayOrder | null): BuyerEvent | null {
  const at = occurredAt ?? observedAt;
  const said = (kind: BuyerEventKind, more: Partial<BuyerEvent> = {}): BuyerEvent => ({ kind, ref: body.key, at, ...more });
  if (body.type === "hot_lead") return body.provider === "explee" ? said("reply") : null;
  if (body.type === "linkedin") return body.event.kind === "reply_received" || body.event.kind === "answered" || (body.event.kind === "message" && body.event.direction === "in") ? said("reply") : null;
  if (body.type === "text") return body.event.kind === "received" ? said("reply") : null;
  if (body.type !== "email") return null;
  const e = body.event;
  switch (e.kind) {
    case "sent": return said("sent", { member: e.userId });
    case "message": return e.direction === "out" && e.addressed ? said("sent", { member: e.userId }) : null;
    case "logged": {
      if (e.direction === "outbound") return e.userId ? said("sent", { member: e.userId }) : null;
      const auto = loggedAway(body, at, order);
      return auto ? said("auto_reply", auto) : said("reply");
    }
    case "received": return null;
  }
}

/** The lines that can say someone answered, by their event's kind. A hot lead from Explee is one too, found by its key. */
export const ANSWER_LINES = ["received", "message", "logged", "reply_received", "answered"] as const;
/** What a line already on a person's log says they answered, for a module that did not hear it then. What a member sent is left out: it could complete a task they still mean to do. A line conversation intake wrote is on everyone the email was to: it is this person's answer only where the reply path read it as theirs (emailAccounts.ts logReceived) and left what it read. */
export function answerOf(line: PlannedObservation, order: DayOrder | null): BuyerEvent | null {
  const { body, observedAt, occurredAt } = line;
  const at = occurredAt ?? observedAt;
  const email = body.type === "email" ? body.event : null;
  if (email?.kind === "message" && email.direction === "in" && !email.reply && !email.class && !email.language) return null;
  if (email?.kind === "received" || (email?.kind === "message" && email.direction === "in")) {
    const away = loggedAway(body, at, order);
    const said = away ? { kind: "auto_reply" as const, ...away } : receivedEvent(email);
    return said && { ...said, ref: body.key, at };
  }
  const event = buyerEventOf(line, order);
  return event?.kind === "sent" ? null : event;
}

/**
 * A person was put on an open deal, or put `back` on one. A CRM's link that doesn't say when it was made counts from
 * when the deal was: a first import of old deals is not news.
 */
export async function tellDealJoined(ctx: MutationCtx, orgId: Org, edge: { streamId: Id<"canonEntities">; fromId: string; toId: string; createdAt: number }, back: boolean): Promise<void> {
  if (!(await feedIsRead(ctx, orgId, BUYER_EVENTS))) return;
  const id = ctx.db.normalizeId("canonEntities", edge.fromId);
  const entity = id ? await ctx.db.get(id) : null;
  const dealId = entity?.orgId === orgId && entity.projectionTable === "deals" ? ctx.db.normalizeId("deals", entity.projectionId) : null;
  const deal: Doc<"deals"> | null = dealId ? await ctx.db.get(dealId) : null;
  if (!deal || deal.isClosed || deal.archivedAt !== undefined) return;
  // The entry that just put them on it.
  const entry = await ctx.db.query("ledgerEntries").withIndex("by_streamId_version", (q) => q.eq("streamId", edge.streamId)).order("desc").first();
  if (back && entry) return tellBuyerEvents(ctx, orgId, edge.toId, [{ kind: "deal", ref: `${edge.streamId}:${entry.version}`, at: entry.observedAt }]);
  const dated = entry?.source.kind === "user" || edge.createdAt !== entry?.observedAt;
  await tellBuyerEvents(ctx, orgId, edge.toId, [{ kind: "deal", ref: edge.streamId, at: dated ? edge.createdAt : Math.min(edge.createdAt, deal.createdAt) }]);
}

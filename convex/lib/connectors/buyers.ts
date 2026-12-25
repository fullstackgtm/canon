import type { ConnectorDecl } from "./registry.ts";

export const BUYER_EVENTS = "buyers.events";

/** What happened with a person (docs/connector-feeds.md, "What buyers do"). */
export const BUYER_EVENT_KINDS = ["reply", "auto_reply", "bounce", "unsubscribe", "deal", "sent"] as const;
export type BuyerEventKind = (typeof BUYER_EVENT_KINDS)[number];

/**
 * What Canon itself sees of the people a workspace writes to, whichever member's mailbox or LinkedIn saw it. An item
 * says that something happened, to whom and when: never what anyone wrote, whose mailbox it was, or on which deal.
 */
export const buyers = {
  id: "buyers",
  label: "What buyers do",
  scope: "workspace",
  auth: "canon",
  env: [],
  feeds: {
    [BUYER_EVENTS]: {
      label: "Replies, bounces, unsubscribes, new deals and sent emails",
      fields: {
        person: { type: "string", label: "Person" },
        kind: { type: "string", label: "What happened" },
        at: { type: "time", label: "When it happened" },
        returnOn: { type: "string", label: "Day they are back" },
        channel: { type: "string", label: "The one way they asked to be left alone" },
        member: { type: "string", label: "Who sent the email" },
      },
      maxItemBytes: 1_024,
    },
  },
} as const satisfies ConnectorDecl;

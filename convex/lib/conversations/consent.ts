/** How much of a conversation's end Jev reads to tell a sale from the rest (classify.ts); the texts below say so. */
export const JEV_TEXT_CHARS = 6000;

/** Who besides the person's own plan gets their words (classify.ts, canonGate.verifyProposals), the same for both channels. */
const JEV_TEXT = [
  `On canoncrm.com, and on your own install if it has a Jev key, a classifier outside your plan can also get part of a conversation ChatGPT looks through: Jev, run by TypeSafe. To tell a sale from the rest, it gets who the conversation is with, up to its last ${JEV_TEXT_CHARS.toLocaleString("en-US")} characters, how many messages each side sent, and whether they are a customer or on an open deal.`,
  "There, if your workspace lets a kind of update found in messages apply by itself, Jev also gets each update of that kind and the words quoted for it, to check them first, whether ChatGPT or Claude found it.",
] as const;

/**
 * What a user agrees to when they turn on "Read my messages" (docs/conversation-intake.md). Its version is
 * stored with the consent; change the version whenever the text changes. Shared by the settings card and
 * conversations.setIntake, the way lib/linkedin/risk.ts is for connecting.
 */
export const INTAKE_TEXT_VERSION = "2026-12-26b";

export const INTAKE_TEXT = [
  "Canon reads your 1:1 LinkedIn conversations with people outside your team: the last 90 days now, and new messages as they arrive. Group chats and spam are skipped.",
  "It keeps the message text, so what it later suggests for your records can quote the conversation.",
  "You, and teammates whose role may read your activity, see the text. Everyone else sees only that a conversation happened.",
  "Your own ChatGPT plan, once connected, looks through each conversation for companies, people and deals to suggest, and for updates to records you have. Your Claude plan does the same only when you press for it, a few conversations at a time. Without a plan, nothing is suggested from LinkedIn.",
  ...JEV_TEXT,
  "Suggested companies, people and deals are added only when you accept them.",
  "Turn this off at any time. \"Delete what was read\" then removes the stored text.",
] as const;

/** The same for a linked Gmail inbox (CI2). */
export const EMAIL_INTAKE_TEXT_VERSION = "2026-12-26b-email";

export const EMAIL_INTAKE_TEXT = [
  "Canon reads the email in this inbox, received and sent, with people outside your team: the last 90 days now, and new mail as it arrives. Newsletters, automated mail and bulk sends are skipped.",
  "It keeps the text of each email, without the quoted history, so what it later suggests for your records can quote the thread.",
  "You, and teammates whose role may read your activity, see the text. Everyone else sees only that an email was sent or received.",
  "Canon suggests the people you and they both wrote to, and their companies, from who wrote to whom and when. This needs no AI plan.",
  "Your own ChatGPT plan, once connected, also looks through each thread for open deals and more people to suggest, and for updates to records you have. Your Claude plan does the same only when you press for it, a few threads at a time.",
  ...JEV_TEXT,
  "Suggested companies, people and deals are added only when you accept them.",
  "Turn this off at any time. \"Delete what was read\" then removes the stored text.",
] as const;

/** The consent text and version a channel's toggle shows and conversations.setIntake checks. */
export const INTAKE_CONSENT = {
  linkedin: { version: INTAKE_TEXT_VERSION, text: INTAKE_TEXT },
  email: { version: EMAIL_INTAKE_TEXT_VERSION, text: EMAIL_INTAKE_TEXT },
} as const;

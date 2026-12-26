/**
 * The one email a person gets after joining the waitlist (docs/onboarding-intent.md, "Waitlist and invitations").
 * Whoever typed the address may not own it, so nothing here comes from the visitor or their website: only the link varies.
 */
import { INSTALL_GUIDE, INSTALL_NEEDS } from "./installGuide.ts";
import { deliveryMode, providerReady } from "./outbound/adapters.ts";
import { appUrl } from "./runtimeConfig.ts";

/** What a stranger could make Canon send in a day by typing other people's addresses, one email each. */
export const WAITLIST_EMAILS_PER_DAY = { limit: 500, windowMs: 86_400_000 };

/** Off until WAITLIST_EMAIL is "on", and then only where Canon really sends, has a sender and knows its own address. */
export const waitlistEmailOn = () =>
  process.env.WAITLIST_EMAIL === "on" && deliveryMode() === "live" && providerReady("email") && appUrl() !== null;

/** An address as one inbox: "a+1@x.com" and "a+2@x.com" reach the same person. */
export const inboxOf = (email: string) => email.toLowerCase().replace(/\+[^@]*(?=@)/, "");

export const waitlistEmail = (link: string) => ({
  subject: "You're on the Canon waitlist",
  text: `You joined the Canon waitlist, and we saved the research on your company.

Open it again any time:
${link}

Anyone who has this link can see the research.

What happens next
Access is by invitation, and we can't give you a date. When it's your turn, we'll email this address, and your workspace opens with this research.

If you'd rather not wait
You can run Canon yourself, free, on your own computer or server. It needs ${INSTALL_NEEDS}. If you've never used Docker, the waitlist is the easier way. The guide:
${INSTALL_GUIDE}

You can take the research with you: copy it from the link above.

If you didn't ask for this, you can ignore it. This is the only email you'll get unless we invite you.`,
});

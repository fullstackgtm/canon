/**
 * The signed state for linking a Gmail or Outlook account through Unipile's hosted login (docs/gmail-sending.md): the
 * Canon user and org, and when it expires (lib/unipileState.ts).
 */
import { HOSTED_LOGIN_MS, openHostedState, signHostedState } from "../unipileState.ts";

export const EMAIL_NOTIFY_PATH = "/email/unipile/notify";
export const EMAIL_STATE_TTL_MS = HOSTED_LOGIN_MS;
const PURPOSE = "canon-email/state";

export type EmailConnectState = { userId: string; orgId: string; expiresAt: number };

export const signEmailState = (apiKey: string, state: EmailConnectState): Promise<string> =>
  signHostedState(apiKey, PURPOSE, [state.userId, state.orgId, state.expiresAt]);

/** The state, if Canon signed it for a mailbox and it has not expired. */
export async function verifyEmailState(apiKey: string, token: string, nowMs: number): Promise<EmailConnectState | null> {
  const parsed = await openHostedState(apiKey, PURPOSE, token);
  if (parsed?.length !== 3) return null;
  const [userId, orgId, expiresAt] = parsed;
  if (typeof userId !== "string" || typeof orgId !== "string" || typeof expiresAt !== "number" || expiresAt < nowMs) return null;
  return { userId, orgId, expiresAt };
}

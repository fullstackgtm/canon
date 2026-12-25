/** The links that let someone choose a password on an install with local sign-in, and the event that shows one to an admin. */
export const LOCAL_LINK_EVENT = "canon-local-link";
/** `resets` names the member whose password the link changes; without it the link is an invitation. */
export type LocalLink = { link: string; resets?: string };

/** The secret goes after the #, which a browser never sends, so no server or proxy logs it. */
export const newPasswordPath = (token: string) => `/sign-in#reset=${token}`;
export const invitationPath = (token: string) => `/sign-up#invite=${token}`;
export function linkInHash(hash: string): { reset?: string; invite?: string } {
  const [, kind, token] = /^#(reset|invite)=(.+)$/.exec(hash) ?? [];
  return kind ? { [kind]: token } : {};
}

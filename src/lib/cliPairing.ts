export const USER_CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const group = `[${USER_CODE_ALPHABET}]{4}`;
const userCode = new RegExp(`^${group}-${group}$`);

export function isPairingCode(code: string) {
  return userCode.test(code);
}

const isEnquiryId = (id: string) => /^[a-z0-9]{31,37}$/.test(id);

function single(url: URL, name: string, valid: (value: string) => boolean) {
  const value = url.searchParams.get(name);
  return url.searchParams.size === 1 && value && valid(value) ? value : null;
}

/** The pages a sign-in on a person's own install goes back to: approving a paired device, and the enquiry an email told of. Never an address from the link itself. */
const KEPT = [
  { path: "/dashboard/cli-auth", name: "code", as: "pair", valid: isPairingCode },
  { path: "/dashboard/home", name: "enquiry", as: "enquiry", valid: isEnquiryId },
] as const;

export function localSignInPath(url: URL): string {
  for (const { path, name, as, valid } of KEPT) {
    const value = url.pathname === path && single(url, name, valid);
    if (value) return `/sign-in?${as}=${value}`;
  }
  return "/sign-in";
}

export function localSignInDestination(url: URL): string {
  for (const { path, name, as, valid } of KEPT) {
    const value = url.pathname === "/sign-in" && single(url, as, valid);
    if (value) return `${path}?${name}=${value}`;
  }
  return "/dashboard";
}

export const USER_CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const group = `[${USER_CODE_ALPHABET}]{4}`;
const userCode = new RegExp(`^${group}-${group}$`);

export function isPairingCode(code: string) {
  return userCode.test(code);
}

function singleCode(url: URL, name: "code" | "pair") {
  const code = url.searchParams.get(name);
  return url.searchParams.size === 1 && code && isPairingCode(code) ? code : null;
}

export function localSignInPath(url: URL): "/sign-in" | `/sign-in?pair=${string}` {
  const code = url.pathname === "/dashboard/cli-auth" && singleCode(url, "code");
  return code ? `/sign-in?pair=${code}` : "/sign-in";
}

export function localSignInDestination(url: URL): "/dashboard" | `/dashboard/cli-auth?code=${string}` {
  const code = url.pathname === "/sign-in" && singleCode(url, "pair");
  return code ? `/dashboard/cli-auth?code=${code}` : "/dashboard";
}

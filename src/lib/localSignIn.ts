import { isPublicPath } from "../publicPaths.ts";
import { safeInternalPath } from "./safeUrl.ts";

/** How a sign-in on a person's own install goes back to the page that asked for it. The hosted app's sign-in reads the same parameter. */
const RETURN = "redirect_url";
const OPENING = "/dashboard";
/** Google sign-in keeps the address in a cookie, which holds about 4,000 characters once encoded again. A longer one opens the opening page. */
const MAX_LENGTH = 2_000;

/** `raw` as a page in this app that needs a sign-in, or null. Anyone can write the address in a link, so another site never passes. */
function pageHere(raw: string | null): string | null {
  const path = safeInternalPath(raw);
  if (!path) return null;
  const url = new URL(path, "http://canon.invalid");
  // A browser reads "/..//other.test" as "//other.test", so what it reads is checked too.
  if (!safeInternalPath(url.pathname) || isPublicPath(url.pathname) || /^\/api(\/|$)/.test(url.pathname)) return null;
  url.searchParams.delete("_rsc"); // Next's own mark on a page it fetches in the background.
  return url.pathname + url.search + url.hash;
}

/** The sign-in page for someone who asked for `url`. */
export function localSignInPath(url: Pick<URL, "pathname" | "search" | "hash">): string {
  const page = pageHere(url.pathname + url.search + url.hash);
  const path = page && page !== OPENING ? `/sign-in?${new URLSearchParams({ [RETURN]: page })}` : "/sign-in";
  return path.length > MAX_LENGTH ? "/sign-in" : path;
}

/** Where the sign-in page at `url` leads. No server sees what follows a #, but the browser carries it to the sign-in page. */
export function localSignInDestination(url: URL): string {
  const page = pageHere(url.searchParams.get(RETURN));
  return page ? page.includes("#") ? page : page + url.hash : OPENING;
}

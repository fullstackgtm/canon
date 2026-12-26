import { isLoopbackHost } from "../../convex/lib/agents/connect.ts";
import { runtimeAuthMode } from "./authMode.ts";
import { configuredSiteUrls } from "./localAuthOrigin.ts";

/** Canon on someone's own server, where sign-in is Canon's and not Clerk's. */
export const ownInstall = () => runtimeAuthMode() === "local" || runtimeAuthMode() === "convex";

/** Whether assistants can connect to this address by signing in: tokens cross plain http only inside one computer. */
export function canSignIn(origin: string): boolean {
  try {
    const url = new URL(origin);
    return url.protocol === "https:" || (url.protocol === "http:" && isLoopbackHost(url.hostname));
  } catch { return false; }
}

/**
 * The own install's address when assistants can connect to it by signing in, else null. It is the configured one, never
 * the request's: behind a proxy the two differ, and a request can name any host.
 */
export function connectOrigin(): string | null {
  const origin = ownInstall() ? configuredSiteUrls()[0]?.origin : undefined;
  return origin && canSignIn(origin) ? origin : null;
}

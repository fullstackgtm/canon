import { ConvexHttpClient } from "convex/browser";
import { api } from "../../convex/_generated/api";
import { HANDOVER_NOTICES, HOME_HREF, navFor } from "../components/shell/nav.ts";

/** How long the server waits for the reads (and the token) before it leaves the choice to the browser. */
const WAIT_MS = 1500;

/** How to get the person's token. The demo app has none and says so, so a sign-in without a token never reads as the demo. */
export type LandingToken = "anonymous" | (() => Promise<string | null | undefined>);

/**
 * The page /dashboard opens for this person, from the same queries and the same rule the page reads in the browser
 * (src/app/dashboard/page.tsx). Null when there is no token, or any read fails, is late or finds no workspace yet: then the page decides.
 * The caller has already checked the sign-in; every read here is made with the person's own token.
 */
export async function dashboardLanding(token: LandingToken): Promise<string | null> {
  const signal = AbortSignal.timeout(WAIT_MS);
  const late = new Promise<null>((resolve) => signal.addEventListener("abort", () => resolve(null), { once: true }));
  const decide = async () => {
    const jwt = token === "anonymous" ? null : await token();
    if (token !== "anonymous" && !jwt) return null;
    const client = new ConvexHttpClient(process.env.NEXT_PUBLIC_CONVEX_URL!, {
      logger: false,
      fetch: (input, init) => fetch(input, { ...init, signal }),
    });
    if (jwt) client.setAuth(jwt);
    const nav = await client.query(api.recipeViews.nav, {});
    if (!nav) return null;
    // Everyone sees Home, so nothing else can change the answer.
    if (nav.home === "home") return HOME_HREF;
    const [mine, modules, available, pages, handover] = await Promise.all([
      client.query(api.permissions.mine, {}), client.query(api.shell.modules, {}),
      client.query(api.integrationsAvailable.status, {}), client.query(api.recipeViews.workspacePages, {}),
      client.query(api.notifications.list, HANDOVER_NOTICES),
    ]);
    if (!mine) return null;
    if (handover.items.some((n) => !n.read)) return HOME_HREF;
    return navFor({ nav, modules, available, pages, tasks: Boolean(mine.objects.task?.read) }).home;
  };
  return Promise.race([decide(), late]).catch(() => null);
}

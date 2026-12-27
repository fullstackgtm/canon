/**
 * Which workspace a link in one of Canon's emails is for (convex/overnightEmail.ts writes it, viewer-gate.tsx follows
 * it on the hosted app). Pure. It changes the workspace someone acts in, and anybody can write a link: so it holds
 * only on the pages those emails open, never where one approves something, and the page says that Canon switched.
 */
const PARAM = "workspace";
const PAGES = ["home", "tasks", "contacts", "icps", "imports", "automations"];
const isWorkspace = (id: string) => /^org_\w+$/.test(id);
const holdsOn = (path: string) => PAGES.some((page) => path === `/dashboard/${page}` || path.startsWith(`/dashboard/${page}/`));

/** The link, saying its workspace where that means something: an own install has one. */
export function inWorkspace(url: URL, clerkOrgId: string): string {
  if (isWorkspace(clerkOrgId) && holdsOn(url.pathname)) url.searchParams.set(PARAM, clerkOrgId);
  return url.toString();
}

/** The workspace a page was opened for, and the page without saying so; null when it is any page. */
export function workspaceOf(path: string, params: URLSearchParams): { id: string; page: string } | null {
  const id = params.get(PARAM);
  if (!id || !isWorkspace(id) || !holdsOn(path)) return null;
  const rest = new URLSearchParams(params);
  rest.delete(PARAM);
  return { id, page: `${path}${rest.size ? `?${rest}` : ""}` };
}

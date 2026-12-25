import assert from "node:assert/strict";
import test from "node:test";
import { createRequire } from "node:module";
import { runInNewContext } from "node:vm";
import { buildSync } from "esbuild";
import { parseHTML } from "linkedom";
import { act, createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";

const require = createRequire(import.meta.url);
const token = "a".repeat(32);
class Redirect extends Error {
  location: string;
  constructor(location: string) {
    super(location);
    this.location = location;
  }
}
function load(entry: string, invited: boolean | Error, cookie?: string) {
  const source = buildSync({
    entryPoints: [entry],
    bundle: true,
    write: false,
    format: "cjs",
    platform: "node",
    jsx: "automatic",
    external: [
      "react",
      "react/*",
      "next/*",
      "@clerk/nextjs",
      "@/components/convex-provider",
      "*/convex/_generated/api",
      "../../api/cli/_lib",
      "../../cli/_lib",
    ],
  }).outputFiles[0].text;
  const stubs: Record<string, unknown> = {
    "next/navigation": {
      redirect: (location: string) => {
        throw new Redirect(location);
      },
    },
    "next/headers": {
      cookies: async () => ({
        get: () => (cookie ? { value: cookie } : undefined),
      }),
    },
    "@clerk/nextjs": {
      SignUp: ({
        routing,
        forceRedirectUrl,
      }: {
        routing: string;
        forceRedirectUrl: string;
      }) =>
        createElement("div", {
          "data-routing": routing,
          "data-redirect": forceRedirectUrl,
        }),
    },
    "@/components/convex-provider": {
      ClerkAuthProvider: ({ children }: { children: ReactNode }) => children,
    },
  };
  const exports: {
    default: (args: {
      searchParams: Promise<Record<string, string>>;
    }) => Promise<ReactNode>;
    GET: (request: Request) => Promise<Response>;
  } = {
    default: async () => {
      throw new Error("Page export missing");
    },
    GET: async () => {
      throw new Error("Route export missing");
    },
  };
  const compiled = { exports };
  runInNewContext(source, {
    module: compiled,
    exports,
    URL,
    URLSearchParams,
    Response,
    Headers,
    process: { env: { NODE_ENV: "production" } },
    require: (id: string) => {
      if (Object.hasOwn(stubs, id)) return stubs[id];
      if (id.endsWith("_generated/api"))
        return { api: { researchSessions: { get: "get" } } };
      if (id.endsWith("cli/_lib"))
        return {
          plainConvexClient: () => ({
            query: async () => {
              if (invited instanceof Error) throw invited;
              return { invited };
            },
          }),
          rateLimit: () => true,
        };
      return require(id);
    },
  });
  return compiled.exports;
}

test("invited signup persists authorization across Clerk steps without reopening public signup", async () => {
  const entry = "src/app/sign-up/[[...sign-up]]/page.tsx";
  await assert.rejects(
    load(entry, false).default({ searchParams: Promise.resolve({}) }),
    (error) => error instanceof Redirect && error.location === "/",
  );
  await assert.rejects(
    load(entry, true).default({
      searchParams: Promise.resolve({ research: token }),
    }),
    (error) =>
      error instanceof Redirect &&
      error.location === `/api/lead-magnet/invite?token=${token}`,
  );
  // An emailed Clerk invitation keeps its ticket through the cookie step, and an existing account signs in to the claim.
  await assert.rejects(
    load(entry, true).default({
      searchParams: Promise.resolve({ research: token, __clerk_ticket: "ticket", __clerk_status: "sign_up" }),
    }),
    (error) =>
      error instanceof Redirect &&
      error.location === `/api/lead-magnet/invite?token=${token}&__clerk_ticket=ticket&__clerk_status=sign_up`,
  );
  await assert.rejects(
    load(entry, true, token).default({
      searchParams: Promise.resolve({ research: token, __clerk_ticket: "ticket", __clerk_status: "sign_in" }),
    }),
    (error) =>
      error instanceof Redirect &&
      error.location.startsWith("/sign-in?") &&
      new URLSearchParams(error.location.split("?")[1]).get("redirect_url") === `/start/${token}/claim`,
  );
  const continued = await load(entry, true, token).default({
    searchParams: Promise.resolve({}),
  });
  const html = renderToStaticMarkup(continued);
  assert.ok(html.includes('data-routing="hash"'));
  assert.ok(html.includes(`/start/${token}/claim`));
  await assert.rejects(
    load(entry, false, token).default({ searchParams: Promise.resolve({}) }),
    (error) =>
      error instanceof Redirect && error.location.startsWith(`/start/${token}`),
  );
  assert.ok(
    renderToStaticMarkup(
      await load(entry, false).default({
        searchParams: Promise.resolve({ __clerk_ticket: "ticket" }),
      }),
    ).includes('data-routing="hash"'),
  );
});

test("the invitation entry route sets an HTTP-only scoped cookie only after validating the session", async () => {
  const entry = "src/app/api/lead-magnet/invite/route.ts";
  assert.equal(
    (
      await load(entry, false).GET(
        new Request(`http://localhost/api/lead-magnet/invite?token=${token}`),
      )
    ).status,
    403,
  );
  const response = await load(entry, true).GET(
    new Request(`http://localhost/api/lead-magnet/invite?token=${token}&__clerk_ticket=ticket`),
  );
  assert.equal(response.status, 303);
  assert.equal(new URL(response.headers.get("location")!).searchParams.get("__clerk_ticket"), "ticket");
  const cookie = response.headers.get("set-cookie") ?? "";
  for (const part of ["HttpOnly", "Path=/sign-up", "SameSite=Lax", "Secure"])
    assert.ok(cookie.includes(part));
  assert.equal(
    new URL(response.headers.get("location")!).searchParams.get("redirect_url"),
    `/start/${token}/claim`,
  );
});

test("lookup failures preserve the invitation for retry without granting signup", async () => {
  const failure = new Error("offline");
  const retry = renderToStaticMarkup(
    await load(
      "src/app/sign-up/[[...sign-up]]/page.tsx",
      failure,
      token,
    ).default({ searchParams: Promise.resolve({}) }),
  );
  assert.match(retry, /Try again/);
  assert.ok(retry.includes(`/sign-up?research=${token}`));
  assert.doesNotMatch(retry, /data-routing/);
  const response = await load(
    "src/app/api/lead-magnet/invite/route.ts",
    failure,
  ).GET(new Request(`http://localhost/api/lead-magnet/invite?token=${token}`));
  assert.equal(response.status, 503);
  assert.equal(response.headers.get("set-cookie"), null);
  assert.match(await response.text(), /Try again/);
});

test("only the verified account can open or claim a hosted invitation", async () => {
  const { window, document } = parseHTML("<html><body></body></html>");
  Object.assign(globalThis, { window, document, IS_REACT_ACT_ENVIRONMENT: true });
  const { createRoot } = await import("react-dom/client");
  const source = buildSync({
    entryPoints: ["src/app/start/[token]/claim/page.tsx"],
    bundle: true,
    write: false,
    format: "cjs",
    platform: "node",
    jsx: "automatic",
    packages: "external",
    external: ["*/convex/_generated/api", "@/*"],
  }).outputFiles[0].text;
  const back = `/start/${token}/claim`;
  const landing = "/dashboard/accounts?segment=best";
  async function visit({
    mode = "clerk", claimed = false, allowed = false, orgId = "org", search = "",
  }: {
    mode?: string;
    claimed?: boolean;
    allowed?: boolean | "pending";
    orgId?: string | null;
    search?: string;
  }) {
    const actions: string[] = [];
    Object.assign(window, { location: { search }, history: { replaceState: (_state: null, _title: string, href: string) => actions.push(href) } });
    let signedIn = true;
    const router = { replace: (href: string) => actions.push(href) };
    const claim = async ({ existingWorkspace }: { existingWorkspace?: boolean }) => {
      actions.push(existingWorkspace === undefined ? "claim" : existingWorkspace ? "claim existing" : "claim new");
      return { redirect: landing };
    };
    const create = async () => { actions.push("create"); return "new"; };
    const stubs: Record<string, unknown> = {
      "next/navigation": {
        useParams: () => ({ token }),
        useRouter: () => router,
      },
      "next/link": ({ children, href }: { children: ReactNode; href: string }) => createElement("a", { href }, children),
      "@/components/crm/use-auth-state": {
        useAuthState: () => ({ isAuthenticated: signedIn }),
      },
      "@/lib/authMode": {
        CONVEX_AUTH: mode === "convex",
        LOCAL_AUTH: mode === "local",
      },
      "@/lib/utils": {},
      "@clerk/nextjs": {
        useAuth: () => {
          assert.equal(allowed, true, "Provisioning requires verified access");
          return { orgId };
        },
        useOrganizationList: () => ({
          isLoaded: true,
          userMemberships: { data: orgId ? [{ organization: { id: orgId, name: "Mine" } }] : [] },
          setActive: () => actions.push("activate"),
        }),
        useClerk: () => {
          assert.equal(mode, "clerk");
          return {
            signOut: ({ redirectUrl }: { redirectUrl: string }) => {
              actions.push(redirectUrl);
              signedIn = false;
            },
          };
        },
      },
      "convex/react": {
        useMutation: () => claim,
        useAction: () => create,
        useQuery: (key: string) =>
          key === "get" ? { invited: true, claimed, status: "ready" }
            : allowed === "pending" ? undefined : allowed,
      },
    };
    const compiled = { exports: {} as { default: () => ReactNode } };
    runInNewContext(source, {
      module: compiled,
      exports: compiled.exports,
      window,
      URLSearchParams,
      process: { env: { NODE_ENV: "production" } },
      require: (id: string) =>
        id.endsWith("_generated/api")
          ? { api: { researchSessions: { get: "get" } } }
          : (stubs[id] ?? require(id)),
    });
    const element = document.createElement("div");
    const root = createRoot(element);
    const render = () => act(async () => root.render(createElement(compiled.exports.default)));
    try {
      await render();
      if (allowed === true && !claimed && orgId && !search.includes("existing=")) await act(async () => { element.querySelector("button")?.click(); });
      if (allowed === false || (claimed && !orgId)) {
        assert.ok(element.querySelector(`a[href="/start/${token}"]`));
        await act(async () => { element.querySelector("button")?.click(); });
      }
      if (!signedIn) {
        await render();
        assert.ok(element.querySelector(`a[href="/sign-in?redirect_url=${encodeURIComponent(back)}"]`));
        assert.ok(element.querySelector(`a[href="/api/lead-magnet/invite?token=${token}"]`));
      }
      return actions;
    } finally {
      await act(async () => root.unmount());
    }
  }
  for (const claimed of [false, true]) {
    assert.deepEqual(await visit({ claimed }), [back]);
    assert.deepEqual(await visit({ claimed, allowed: true, search: "?workspace=org&existing=0" }), ["claim new", landing]);
  }
  assert.deepEqual(await visit({ allowed: true, search: "?workspace=org&existing=1" }), ["claim existing", landing]);
  // A shared workspace never receives the research without being chosen.
  const opened = ["create", "?workspace=new&existing=0", "activate"];
  assert.deepEqual(await visit({ allowed: true }), opened);
  // Nor does one an older version of the page left in the URL, which didn't say if it was new.
  assert.deepEqual(await visit({ allowed: true, search: "?workspace=org" }), opened);
  // A new person is never asked: their workspace is created, and the page it remounts as claims.
  assert.deepEqual(await visit({ allowed: true, orgId: null }), opened);
  assert.deepEqual(await visit({ allowed: true, orgId: "new", search: "?workspace=new&existing=0" }), ["claim new", landing]);
  assert.deepEqual(await visit({ claimed: true, allowed: "pending" }), []);
  assert.deepEqual(await visit({ claimed: true, allowed: true, orgId: null }), []);
  for (const mode of ["convex", "local"])
    assert.deepEqual(await visit({ mode }), []);
});

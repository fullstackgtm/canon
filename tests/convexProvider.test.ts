import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { runInNewContext } from "node:vm";
import type { AuthTokenFetcher } from "convex/react";
import { anyApi, makeFunctionReference } from "convex/server";
import { buildSync } from "esbuild";
import { parseHTML } from "linkedom";
import { act, Activity, createElement, StrictMode, useEffect, useLayoutEffect, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";

const require = createRequire(import.meta.url);
const sdk = require("convex/react") as typeof import("convex/react");
const { useConvex, useAction, useMutation, useConvexAuth } = sdk;
type Client = ReturnType<typeof useConvex>;
const { window, document } = parseHTML("<html><body></body></html>");
const sockets: Socket[] = [];
const frames: string[] = [];

class Socket {
  onopen!: () => void;
  onmessage!: (message: { data: string }) => void;
  onclose!: (event: { code: number; reason: string }) => void;
  viewer = "guest";
  closed = false;
  constructor() { sockets.push(this); }
  send(text: string) {
    const { type, value, args } = JSON.parse(text);
    if (type === "Authenticate") {
      const claims = value && JSON.parse(Buffer.from(value.split(".")[1], "base64url").toString());
      this.viewer = claims ? `${claims.sub}/${claims.org_id || claims.o?.id || "none"}` : "guest";
      frames.push(`Auth ${this.viewer}`);
    }
    if (type === "Action" || type === "Mutation") frames.push(`${type} ${args[0].from} as ${this.viewer}`);
  }
  receive(data: object) { this.onmessage({ data: JSON.stringify(data) }); }
  connect() {
    this.onopen();
    if (this.viewer !== "guest") this.receive({
      type: "Transition", modifications: [],
      startVersion: { ts: "AAAAAAAAAAA=", identity: 0, querySet: 0 },
      endVersion: { ts: "AQAAAAAAAAA=", identity: 1, querySet: 1 },
    });
  }
  close(code = 1000) {
    this.closed = true;
    this.onclose({ code, reason: "fixture" });
  }
}

Object.assign(globalThis, { window, document, WebSocket: Socket, IS_REACT_ACT_ENVIRONMENT: true });
const { createRoot } = await import("react-dom/client");
const a = { userId: "one", sessionId: "first", orgId: "a" as string | null, orgRole: "member" };
const b = { ...a, orgId: "b" };
const jwt = (claims: object) => `e30.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.fixture`;

const source = buildSync({
  stdin: {
    contents: 'export * from "./src/components/convex-provider"; export * from "./src/components/convex-auth-lifetime";',
    resolveDir: process.cwd(),
  },
  bundle: true, write: false,
  platform: "node", format: "cjs", jsx: "automatic", packages: "external",
  external: ["@/lib/toast", "*/convex/_generated/api"],
}).outputFiles[0].text;

function loadProvider(mode: string, {
  clerk, getToken = async () => null, warning, Client = sdk.ConvexReactClient, signedIn = () => true,
  authToken = () => null,
}: {
  clerk?: object;
  authToken?: () => string | null;
  getToken?: (options: { forceRefreshToken: boolean }) => Promise<string | null>;
  warning?: (message: string) => void;
  Client?: typeof sdk.ConvexReactClient;
  signedIn?: () => boolean;
} = {}) {
  const compiled = { exports: {} };
  const env = { NODE_ENV: mode === "dev" ? "development" : "production", NEXT_PUBLIC_CANON_AUTH: mode, NEXT_PUBLIC_CONVEX_URL: "http://127.0.0.1:1" };
  runInNewContext(source, {
    module: compiled, window, document, atob, TextDecoder, AbortController, queueMicrotask, console,
    process: { env },
    fetch: async () => ({ ok: true, json: async () => ({ token: await getToken({ forceRefreshToken: false }) }) }),
    require(id: string) {
      if (id === "convex/react") return { ...sdk, ConvexReactClient: Client };
      if (id === "@clerk/nextjs") return clerk;
      if (id === "@convex-dev/auth/react") return { useAuthToken: authToken };
      if (id === "@/lib/toast") return { toast: { warning } };
      if (id === "@convex-dev/auth/nextjs") return {
        ConvexAuthNextjsProvider: ({ client, children }: { client: Client; children: ReactNode }) =>
          createElement(sdk.ConvexProviderWithAuth, {
            client, useAuth: () => ({ isLoading: false, isAuthenticated: signedIn(), fetchAccessToken: getToken }),
          }, children),
      };
      if (id.endsWith("_generated/api")) return { api: anyApi };
      return require(id);
    },
  });
  return compiled.exports as typeof import("../src/components/convex-auth-lifetime.ts") & {
    ConvexClientProvider: (props: { waitForAuth: boolean; children?: ReactNode }) => ReactNode;
  };
}

test("the hosted provider never reconnects a pending action or mutation as another Clerk identity", async (t) => {
  let viewer: typeof a | null | undefined;
  let refresh: Promise<string | null> | undefined;
  let missCache = false;
  const warnings: string[] = [];
  const getToken = async ({ template, skipCache }: { template?: string; skipCache: boolean }) => {
    if (!viewer || (!skipCache && missCache)) return null;
    if (skipCache && refresh) return refresh;
    const { userId: sub, sessionId: sid, orgId } = viewer;
    return template ? jwt({ sub, org_id: orgId ?? "" }) : jwt({ sub, sid, o: { id: orgId } });
  };
  const clerk = {
    ClerkProvider: ({ children }: { children: ReactNode }) => children,
    useAuth: () => ({
      ...viewer, isLoaded: viewer !== undefined, isSignedIn: Boolean(viewer), getToken,
      sessionClaims: viewer?.orgId === "b" ? { aud: "convex" } : {},
    }),
    useSession: () => ({
      isLoaded: viewer !== undefined, isSignedIn: Boolean(viewer),
      session: viewer && { id: viewer.sessionId, user: { id: viewer.userId }, lastActiveOrganizationId: viewer.orgId, getToken },
    }),
  };
  const { ConvexClientProvider, observeConvexAuth } = loadProvider("clerk", { clerk, warning: message => warnings.push(message) });
  const clients = new Set<ReturnType<typeof useConvex>>();
  const errors: Error[] = [];
  const results: unknown[] = [];
  let submit!: (from: string) => void;
  let primary!: Client;
  function Probe({ name }: { name: string }) {
    const client = useConvex();
    const save = useMutation(makeFunctionReference<"mutation">("fixture:save"));
    const run = useAction(makeFunctionReference<"action">("fixture:run"));
    useEffect(() => {
      clients.add(client);
      if (name !== "primary") return;
      primary = client;
      submit = (from) => {
        for (const call of [save, run]) void call({ from }).then(value => results.push(value), error => errors.push(error));
      };
    }, [client, name, save, run]);
    return "ready";
  }
  const tree = (key: string) => createElement(ConvexClientProvider, { key, waitForAuth: false }, createElement(Probe, { name: key }));
  const root = createRoot(document.body);
  t.after(async () => {
    await act(async () => root.unmount());
    for (const client of clients) await client.close();
  });
  const render = (next: typeof viewer, peer = false, mode: "visible" | "hidden" = "visible") => act(async () => {
    viewer = next;
    const activity = { mode, children: [tree("primary"), peer && tree("peer")] };
    root.render(createElement(StrictMode, null, createElement(Activity, activity)));
  });
  const socket = () => sockets[sockets.length - 1];
  const reconnect = () => act(async () => {
    window.dispatchEvent(new window.Event("online"));
    socket().connect();
  });
  const canLeave = () => window.dispatchEvent(new window.Event("beforeunload", { cancelable: true }));

  assert.equal(renderToStaticMarkup(tree("server")), "");
  await render(undefined);
  assert.equal(sockets.length, 0);
  await render(a);
  assert.equal(document.body.textContent, "");
  await reconnect();
  socket().close(1006);
  const stale = submit;
  submit("a");
  await render(b);
  await reconnect();
  assert.deepEqual(frames.splice(0), ["Auth one/a", "Auth one/b"]);
  assert.equal(errors.length, 2);
  assert.equal(warnings.length, 1);
  assert.equal(canLeave(), true);
  await act(async () => stale("stale"));
  assert.equal(errors.length, 4);

  socket().close(1006);
  submit("b");
  assert.equal(canLeave(), false);
  await render({ ...b });
  await reconnect();
  assert.deepEqual(frames.splice(0), ["Auth one/b", "Mutation b as one/b", "Action b as one/b"]);
  await act(async () => {
    socket().receive({ type: "ActionResponse", requestId: 1, success: true, result: "ran", logLines: [] });
    socket().receive({ type: "MutationResponse", requestId: 0, success: true, result: "saved", ts: "AgAAAAAAAAA=", logLines: [] });
    socket().receive({
      type: "Transition", modifications: [],
      startVersion: { ts: "AQAAAAAAAAA=", identity: 1, querySet: 1 },
      endVersion: { ts: "AgAAAAAAAAA=", identity: 1, querySet: 1 },
    });
  });
  assert.deepEqual(results.sort(), ["ran", "saved"]);
  // A page still loading its rows has nothing to lose, so the browser doesn't ask before leaving.
  void primary.action(makeFunctionReference<"action">("records:count"), {}).catch(() => {});
  assert.equal(canLeave(), true);

  for (const next of [a, { ...a, userId: "two" }, { ...a, userId: "two", sessionId: "second" }, { ...a, orgId: null }]) {
    const old = socket();
    await render(next);
    assert.equal(old.closed, true);
    await reconnect();
  }
  assert.deepEqual(frames.splice(0), ["Action undefined as one/b", "Auth one/a", "Auth two/a", "Auth two/a", "Auth one/none"]);
  assert.equal(warnings.length, 1);
  await render(null);
  assert.equal(document.body.textContent, "ready");
  let invalidated = 0;
  observeConvexAuth(primary, () => invalidated++);
  assert.equal(invalidated, 1);
  const count = sockets.length;
  await render(undefined);
  assert.equal(sockets.length, count);

  for (const token of [null, jwt({ sub: "one", org_id: "b" })]) {
    await render(undefined);
    let resolve!: (token: string | null) => void;
    refresh = new Promise(done => { resolve = done; });
    await render(a);
    await reconnect();
    const previousSocketCount: number = sockets.length;
    const events: string[] = [];
    observeConvexAuth(primary, () => events.push(`revoked while ${document.body.textContent}`));
    socket().close(1006);
    submit("a");
    await act(async () => resolve(token));
    assert.deepEqual(events, ["revoked while ready"]);
    assert.equal(canLeave(), true);
    assert.deepEqual(frames.splice(0), ["Auth one/a"]);
    refresh = undefined;
    await act(async () => {
      if (token) document.querySelector<HTMLButtonElement>("[role=alert] button")!.click();
      else window.dispatchEvent(new window.Event("online"));
    });
    assert.equal(sockets.length - previousSocketCount, 1);
    await reconnect();
    assert.equal(document.body.textContent, "ready");
    assert.deepEqual(frames.splice(0), ["Auth one/a"]);
  }
  assert.equal(warnings.length, 3);
  assert.equal(errors.length, 8);

  const sameViewer = socket();
  observeConvexAuth(primary, () => invalidated++);
  missCache = true;
  await render({ ...a, orgRole: "admin" });
  await act(async () => sameViewer.receive({
    type: "Transition", modifications: [],
    startVersion: { ts: "AQAAAAAAAAA=", identity: 1, querySet: 1 },
    endVersion: { ts: "AgAAAAAAAAA=", identity: 2, querySet: 1 },
  }));
  missCache = false;
  assert.equal(socket(), sameViewer);
  assert.equal(invalidated, 1);
  assert.equal(document.body.textContent, "ready");
  assert.deepEqual(frames.splice(0), ["Auth one/a"]);

  await render(b, true);
  assert.equal(invalidated, 2);
  await act(async () => { for (const peer of sockets.slice(-2)) peer.connect(); });
  assert.equal(document.body.textContent, "readyready");
  await render(b);
  assert.equal(socket().closed, true);
  submit("b");
  assert.deepEqual(frames, ["Auth one/b", "Auth one/b", "Mutation b as one/b", "Action b as one/b"]);
  await render(b, false, "hidden");
  assert.equal(canLeave(), true);
  await render(b);
  await reconnect();
  assert.equal(document.body.textContent, "ready");
  assert.deepEqual(frames.slice(4), ["Auth one/b"]);
});

for (const mode of ["local", "convex"]) {
  test(`${mode} auth never replays a mutation or a retained action after the SDK rejects a session`, async t => {
    const events: string[] = [];
    let sub = "one";
    let missing = false;
    const { ConvexClientProvider, observeConvexAuth } = loadProvider(mode, {
      getToken: async () => {
        if (!missing) return jwt({ sub });
        missing = false;
        return null;
      },
      warning: () => events.push("warning"),
    });
    let client!: Client;
    function Probe() {
      const current = useConvex();
      const { isAuthenticated } = useConvexAuth();
      useEffect(() => { client = current; }, [current]);
      return isAuthenticated ? "signed in" : "guest";
    }
    const root = createRoot(document.body);
    t.after(async () => { await act(async () => root.unmount()); });
    frames.length = 0;
    await act(async () => root.render(createElement(StrictMode, null,
      createElement(ConvexClientProvider, { waitForAuth: mode === "local" }, createElement(Probe)))));
    await act(async () => sockets.at(-1)!.connect());
    assert.deepEqual(frames.splice(0), ["Auth one/none"]);
    const save = makeFunctionReference<"mutation">("fixture:save");
    const run = makeFunctionReference<"action">("fixture:run");
    for (const next of ["one", "missing", "two", "one"]) {
      assert.equal(document.body.textContent, "signed in");
      const old = client;
      const first = sockets.at(-1)!;
      const previous = sub;
      if (next === "missing") missing = true;
      else sub = next;
      observeConvexAuth(old, () => events.push(`revoked while ${document.body.textContent}`));
      const rejected = () => events.push("rejected");
      void old.mutation(save, { from: "pending" }).catch(rejected);
      await act(async () => {
        first.receive({ type: "AuthError", baseVersion: 1, authUpdateAttempted: true, error: "expired" });
        void old.action(run, { from: "queued" }).catch(rejected);
        void old.mutation(save, { from: "queued" }).catch(rejected);
      });
      assert.deepEqual(events.splice(0), ["revoked while signed in", "warning", "rejected", "rejected", "rejected"]);
      await assert.rejects(old.action(run, { from: "retained" }));
      if (next === "missing") {
        assert.equal(sockets.at(-1), first, "a second loss for this account waits for recovery");
        await act(async () => { window.dispatchEvent(new window.Event("online")); });
      }
      await act(async () => sockets.at(-1)!.connect());
      assert.deepEqual(frames.splice(0), [`Mutation pending as ${previous}/none`, `Auth ${sub}/none`]);
      assert.notEqual(client, old);
      assert.equal(document.body.textContent, "signed in");
    }
  });
}

test("an auth observer can only bind to a live SDK confirmation, even during a batched return", async () => {
  let fetch!: AuthTokenFetcher;
  let report!: (ok: boolean) => void;
  class Transport extends sdk.ConvexReactClient {
    override setAuth(token: AuthTokenFetcher, change: (ok: boolean) => void) {
      fetch = token;
      report = change;
    }
  }
  const { convexClientLifetime, observeConvexAuth } = loadProvider("convex", { Client: Transport });
  const owner = convexClientLifetime("http://127.0.0.1:1", "self-hosted");
  const events: string[] = [];
  const client = owner.current();
  const bind = (target: Client, name: string) => observeConvexAuth(target, () => events.push(name));
  const update = (ok: boolean) => events.push(ok ? "signed in" : "signed out");
  bind(client, "pending");
  assert.deepEqual(events.splice(0), ["pending"]);
  let finish!: (token: string) => void;
  client.setAuth(() => new Promise(resolve => { finish = resolve; }), update);
  const staleReport = report;
  const stale = fetch({ forceRefreshToken: true });
  client.clearAuth();
  let token = jwt({ sub: "one" });
  client.setAuth(async () => token, update);
  assert.equal(await fetch({ forceRefreshToken: false }), token);
  report(true);
  const unsubscribe = bind(client, "detached");
  unsubscribe();
  unsubscribe();
  bind(client, "active");
  staleReport(false);
  finish(jwt({ sub: "two" }));
  assert.equal(await stale, null);
  for (token of [jwt({ sub: "one", iat: 5 }), jwt({}), "opaque"]) {
    assert.equal(await fetch({ forceRefreshToken: true }), token);
  }
  assert.deepEqual(events.splice(0), ["signed in"]);
  report(false);
  report(true);
  bind(client, "expired");
  assert.deepEqual(events.splice(0), ["active", "signed out", "expired"]);
  const fresh = owner.current();
  assert.notEqual(fresh, client);
  fresh.setAuth(async () => "opaque", update);
  report(true);
  bind(fresh, "fresh");
  void fresh.close();
  bind(fresh, "closed");
  assert.deepEqual(events, ["signed in", "fresh", "closed"]);
});

test("repeated missing or rejected refreshes pause until a manual or network retry", async t => {
  let failure: "missing" | "rejected" | null = null;
  const { ConvexClientProvider } = loadProvider("convex", {
    getToken: async ({ forceRefreshToken }) => {
      if (!forceRefreshToken || !failure) return jwt({ sub: "one" });
      return failure === "missing" ? null : jwt({ sub: "one", iat: 2, exp: 3601 });
    },
  });
  const root = createRoot(document.body);
  t.after(async () => { await act(async () => root.unmount()); });
  for (const retry of ["manual", "online"]) {
    const before = sockets.length;
    failure = retry === "manual" ? "missing" : "rejected";
    await act(async () => root.render(createElement(ConvexClientProvider, { key: retry, waitForAuth: true }, "child")));
    for (let attempt = 0; attempt < 2; attempt++) {
      const socket = sockets.at(-1)!;
      await act(async () => socket.connect());
      if (failure === "rejected") {
        await act(async () => socket.receive({ type: "AuthError", baseVersion: 1, authUpdateAttempted: true, error: "rejected" }));
      }
    }
    assert.equal(sockets.length - before, 2);
    const button = document.querySelector<HTMLButtonElement>("[role=alert] button");
    assert.ok(button);
    failure = null;
    await act(async () => {
      if (retry === "manual") button.click();
      else window.dispatchEvent(new window.Event("online"));
    });
    assert.equal(sockets.length - before, 3);
    await act(async () => sockets.at(-1)!.connect());
    assert.equal(document.body.textContent, "child");
  }
});

for (const [mode, change, next] of [
  ["clerk", "Clerk organization switch", b],
  ["convex", "Convex account switch", { ...a, userId: "two" }],
  ["convex", "Convex sign-out", null],
] as const) {
  test(`${change} retires the previous client before layout effects run`, async t => {
    let viewer: typeof a | null = a;
    let issued = 1;
    let opaque = false;
    const authToken = () => viewer && jwt({ sub: viewer.userId, org_id: viewer.orgId, iat: issued });
    const getToken = async () => authToken();
    const { ConvexClientProvider, observeConvexAuth } = loadProvider(mode, {
      clerk: {
        ClerkProvider: ({ children }: { children: ReactNode }) => children,
        useAuth: () => ({ ...viewer, isLoaded: true, isSignedIn: true }),
        useSession: () => ({ session: { id: viewer?.sessionId, user: { id: viewer?.userId }, getToken } }),
      },
      authToken: () => opaque ? "opaque" : authToken(),
      getToken, signedIn: () => Boolean(viewer), warning: () => {},
    });
    const events: string[] = [];
    let current!: Client;
    function Probe() {
      const client = useConvex();
      useLayoutEffect(() => { current = client; }, [client]);
      return null;
    }
    function Parent({ retained }: { retained?: Client }) {
      useLayoutEffect(() => {
        if (!retained) return;
        let active = true;
        const stop = observeConvexAuth(retained, () => { active = false; });
        stop();
        events.push(active ? "active" : "revoked");
        void retained.action(makeFunctionReference<"action">("fixture:run"), { from: "retained" })
          .catch(() => { events.push("rejected"); });
      });
      return createElement(ConvexClientProvider, { waitForAuth: false }, createElement(Probe));
    }
    const root = createRoot(document.body);
    t.after(async () => { await act(async () => root.unmount()); });
    const render = (retained?: Client) => act(async () => root.render(createElement(Parent, { retained })));
    await render();
    await act(async () => sockets.at(-1)!.connect());
    const first = current;
    const socket = sockets.at(-1)!;
    issued++;
    await render();
    assert.equal(current, first);
    if (mode === "convex") {
      opaque = true;
      await render();
      assert.equal(current, first);
      opaque = false;
    }
    frames.length = 0;
    viewer = next;
    await render(first);
    assert.deepEqual([...events, ...frames], ["revoked", "rejected"]);
    assert.equal(socket.closed, true);
    if (viewer) await act(async () => sockets.at(-1)!.connect());
    assert.notEqual(current, first);
  });
}

test("a direct provider never commits a cached private query for a signed-out visitor", async t => {
  let signedIn = true;
  const { ConvexClientProvider } = loadProvider("convex", {
    signedIn: () => signedIn, getToken: async () => jwt({ sub: "one" }),
  });
  const views: string[] = [];
  function Probe() {
    const { isAuthenticated } = useConvexAuth();
    const value = sdk.useQuery(makeFunctionReference<"query">("fixture:private"));
    const view = `${isAuthenticated ? "member" : "guest"} ${value ?? "pending"}`;
    useEffect(() => { views.push(view); }, [view]);
    return view;
  }
  const root = createRoot(document.body);
  t.after(async () => { await act(async () => root.unmount()); });
  const render = () => act(async () => root.render(createElement(ConvexClientProvider, { waitForAuth: false }, createElement(Probe))));
  await render();
  assert.equal(document.body.textContent, "guest pending");
  const socket = sockets.at(-1)!;
  await act(async () => {
    socket.connect();
    socket.receive({
      type: "Transition",
      startVersion: { ts: "AQAAAAAAAAA=", identity: 1, querySet: 1 },
      endVersion: { ts: "AgAAAAAAAAA=", identity: 1, querySet: 1 },
      modifications: [{ type: "QueryUpdated", queryId: 0, value: "private", logLines: [] }],
    });
  });
  assert.equal(document.body.textContent, "member private");
  views.length = 0;
  signedIn = false;
  await render();
  await act(async () => sockets.at(-1)!.connect());
  assert.deepEqual(views, ["guest pending"]);
});

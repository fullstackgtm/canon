import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { makeFunctionReference } from "convex/server";
import { buildSync } from "esbuild";
import { parseHTML } from "linkedom";
import { act, Activity, createElement, StrictMode, useEffect, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";

const require = createRequire(import.meta.url);
const { useConvex, useAction, useMutation } = require("convex/react") as typeof import("convex/react");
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
  const source = buildSync({
    entryPoints: ["src/components/convex-provider.tsx"], bundle: true, write: false,
    platform: "node", format: "cjs", jsx: "automatic", packages: "external",
    external: ["@/lib/toast", "*/convex/_generated/api"],
  }).outputFiles[0].text;
  const compiled = { exports: {} };
  runInNewContext(source, {
    module: compiled, window, document, atob, TextDecoder, queueMicrotask, console,
    process: { env: { NODE_ENV: "production", NEXT_PUBLIC_CONVEX_URL: "http://127.0.0.1:1" } },
    require(id: string) {
      if (id === "@clerk/nextjs") return clerk;
      if (id === "@/lib/toast") return { toast: { warning: (message: string) => warnings.push(message) } };
      if (id === "@convex-dev/auth/nextjs" || id.endsWith("_generated/api")) return {};
      return require(id);
    },
  });
  const { ConvexClientProvider } = compiled.exports as {
    ConvexClientProvider: (props: { waitForAuth: boolean; children?: ReactNode }) => ReactNode;
  };
  const clients = new Set<ReturnType<typeof useConvex>>();
  const errors: Error[] = [];
  const results: unknown[] = [];
  let submit!: (from: string) => void;
  function Probe({ name }: { name: string }) {
    const client = useConvex();
    const save = useMutation(makeFunctionReference<"mutation">("fixture:save"));
    const run = useAction(makeFunctionReference<"action">("fixture:run"));
    useEffect(() => {
      clients.add(client);
      if (name === "primary") submit = (from) => {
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
  assert.equal(canLeave(), true);

  for (const next of [a, { ...a, userId: "two" }, { ...a, userId: "two", sessionId: "second" }, { ...a, orgId: null }]) {
    const old = socket();
    await render(next);
    assert.equal(old.closed, true);
    await reconnect();
  }
  assert.deepEqual(frames.splice(0), ["Auth one/a", "Auth two/a", "Auth two/a", "Auth one/none"]);
  assert.equal(warnings.length, 1);
  await render(null);
  assert.equal(document.body.textContent, "ready");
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
    socket().close(1006);
    submit("a");
    await act(async () => resolve(token));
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
  missCache = true;
  await render({ ...a, orgRole: "admin" });
  await act(async () => sameViewer.receive({
    type: "Transition", modifications: [],
    startVersion: { ts: "AQAAAAAAAAA=", identity: 1, querySet: 1 },
    endVersion: { ts: "AgAAAAAAAAA=", identity: 2, querySet: 1 },
  }));
  missCache = false;
  assert.equal(socket(), sameViewer);
  assert.equal(document.body.textContent, "ready");
  assert.deepEqual(frames.splice(0), ["Auth one/a"]);

  await render(b, true);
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

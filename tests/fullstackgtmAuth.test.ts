import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import {
  credentialsPath,
  deleteCredential,
  getCredential,
  checkHubspotKey,
  resolveHubspotAccessToken,
  runHubspotLoopbackLogin,
  storeCredential,
  validateClayApiKey,
} from "../engine/src/index.ts";
import { HUBSPOT_SYNC_SCOPES, missingHubspotScopes } from "../engine/src/connectors/hubspotScopes.ts";
import { createSecretMaskRenderer } from "../engine/src/cli/shared.ts";
import { cli } from "./support/cli.ts";
import { fakeHubspotFetch, northwindPortal } from "../engine/src/sync/hubspotImport/testing/fakeHubspot.ts";

const repoRoot = resolve(import.meta.dirname, "..");

function withTempHome<T>(run: () => Promise<T> | T): Promise<T> | T {
  const dir = mkdtempSync(join(tmpdir(), "fsgtm-auth-"));
  const previous = process.env.FSGTM_HOME;
  process.env.FSGTM_HOME = dir;
  const restore = () => {
    if (previous === undefined) delete process.env.FSGTM_HOME;
    else process.env.FSGTM_HOME = previous;
    rmSync(dir, { recursive: true, force: true });
  };
  try {
    const result = run();
    if (result instanceof Promise) {
      return result.finally(restore);
    }
    restore();
    return result;
  } catch (error) {
    restore();
    throw error;
  }
}

function jsonResponse(body: unknown) {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

test("masked secret renderer cancels the Enter repaint after input settles", async () => {
  const output: string[] = [];
  let length = 73;
  const renderer = createSecretMaskRenderer({
    label: "openrouter API key (sk-or-...)",
    lineLength: () => length,
    write: (value) => output.push(value),
  });
  renderer.write("openrouter API key (sk-or-...): ");
  renderer.mute();
  renderer.write("pasted secret");
  await Promise.resolve();
  assert.match(output.at(-1) ?? "", /73 characters received/);

  output.length = 0;
  renderer.write("enter");
  length = 0; // readline.close() clears its internal line buffer
  renderer.settle();
  await Promise.resolve();
  assert.deepEqual(output, []);
});

test("credential store round-trips and is private to the user", () =>
  withTempHome(() => {
    const now = new Date().toISOString();
    storeCredential("hubspot", {
      kind: "private_app",
      accessToken: "pat-test",
      createdAt: now,
      updatedAt: now,
    });
    assert.equal(getCredential("hubspot")?.accessToken, "pat-test");
    assert.equal(statSync(credentialsPath()).mode & 0o777, 0o600);
    assert.equal(deleteCredential("hubspot"), true);
    assert.equal(getCredential("hubspot"), null);
    assert.equal(existsSync(credentialsPath()), false);
  }));

test("resolve returns stored private app tokens as-is", () =>
  withTempHome(async () => {
    const now = new Date().toISOString();
    storeCredential("hubspot", {
      kind: "private_app",
      accessToken: "pat-test",
      createdAt: now,
      updatedAt: now,
    });
    assert.equal(await resolveHubspotAccessToken(), "pat-test");
  }));

test("resolve silently refreshes expired oauth tokens and persists the result", () =>
  withTempHome(async () => {
    const now = new Date().toISOString();
    storeCredential("hubspot", {
      kind: "oauth",
      accessToken: "stale-token",
      refreshToken: "refresh-1",
      expiresAt: Date.now() - 1000,
      clientId: "client",
      clientSecret: "secret",
      createdAt: now,
      updatedAt: now,
    });

    const requests: string[] = [];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      requests.push(String(init?.body));
      return jsonResponse({
        access_token: "fresh-token",
        refresh_token: "refresh-2",
        expires_in: 1800,
      });
    }) as typeof fetch;

    assert.equal(await resolveHubspotAccessToken({ fetchImpl }), "fresh-token");
    assert.match(requests[0], /grant_type=refresh_token/);
    assert.match(requests[0], /refresh_token=refresh-1/);

    const stored = getCredential("hubspot");
    assert.equal(stored?.accessToken, "fresh-token");
    assert.equal(stored?.refreshToken, "refresh-2");

    // A fresh token resolves without another network call.
    const fetchBomb = (async () => {
      throw new Error("should not be called");
    }) as unknown as typeof fetch;
    assert.equal(await resolveHubspotAccessToken({ fetchImpl: fetchBomb }), "fresh-token");
  }));

test("loopback oauth captures the code locally and exchanges it directly", async () => {
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    assert.match(url, /oauth\/v1\/token/);
    const body = String(init?.body);
    assert.match(body, /grant_type=authorization_code/);
    assert.match(body, /code=test-code/);
    assert.match(body, /redirect_uri=http%3A%2F%2Flocalhost%3A18763%2Fcallback/);
    return jsonResponse({
      access_token: "oauth-access",
      refresh_token: "oauth-refresh",
      expires_in: 1800,
    });
  }) as typeof fetch;

  const tokens = await runHubspotLoopbackLogin({
    clientId: "client",
    clientSecret: "secret",
    port: 18763,
    fetchImpl,
    log: () => {},
    openUrl: async (authorizeUrl) => {
      const url = new URL(authorizeUrl);
      assert.equal(url.searchParams.get("client_id"), "client");
      const state = url.searchParams.get("state");
      // Simulate the provider redirecting the browser back to the CLI.
      // connection: close so no keep-alive socket holds the test process open for ~4 s.
      await fetch(`http://127.0.0.1:18763/callback?code=test-code&state=${state}`, { headers: { connection: "close" } });
    },
  });

  assert.equal(tokens.accessToken, "oauth-access");
  assert.equal(tokens.refreshToken, "oauth-refresh");
});

test("loopback oauth rejects forged states without exchanging anything", async () => {
  const fetchBomb = (async () => {
    throw new Error("exchange must not happen");
  }) as unknown as typeof fetch;

  await assert.rejects(
    runHubspotLoopbackLogin({
      clientId: "client",
      clientSecret: "secret",
      port: 18764,
      fetchImpl: fetchBomb,
      log: () => {},
      openUrl: async () => {
        await fetch(`http://127.0.0.1:18764/callback?code=evil&state=forged`, { headers: { connection: "close" } });
      },
    }),
    /state mismatch/,
  );
});

test("a HubSpot key is checked by what it can read, whether or not HubSpot describes it, and every refusal says what to change", async () => {
  const portal = (options = {}) => fakeHubspotFetch(northwindPortal(options));
  // HubSpot documents introspection for private apps only: a service key has to pass without it.
  const undescribed = (inner: typeof fetch) => ((input: RequestInfo | URL, init?: RequestInit) =>
    String(input).includes("/private-apps/") ? Promise.resolve(new Response("{}", { status: 404 })) : inner(input, init)) as typeof fetch;
  const reason = async (key: string, fetchImpl: typeof fetch) => {
    const checked = await checkHubspotKey(key, fetchImpl);
    assert.equal(checked.ok, false);
    return checked.ok ? "" : checked.reason;
  };
  const always = (status: number) => (async () => new Response("pat-secret", { status })) as unknown as typeof fetch;

  for (const fetchImpl of [portal(), undescribed(portal())]) {
    const checked = await checkHubspotKey("t", fetchImpl);
    assert.ok(checked.ok && HUBSPOT_SYNC_SCOPES.every((scope) => checked.scopes.includes(scope)));
  }
  for (const fetchImpl of [portal({ forbidden: ["owners", "deals"] }), undescribed(portal({ forbidden: ["owners", "deals"] }))]) {
    assert.match(await reason("t", fetchImpl), /missing crm\.objects\.owners\.read, crm\.objects\.deals\.read: choose Edit/);
  }
  assert.match(await reason("pat-secret", always(401)), /doesn't accept this key/);
  // An outage says nothing about the key.
  assert.match(await reason("pat-secret", always(503)), /didn't answer \(HTTP 503\).*Nothing was saved/);
  assert.match(await reason("pat-secret", (async () => { throw new Error("offline"); }) as unknown as typeof fetch), /couldn't reach HubSpot/);
  for (const status of [401, 403, 503]) assert.doesNotMatch(await reason("pat-secret", always(status)), /pat-secret/);

  const unasked = (async () => assert.fail("a hidden key is refused before HubSpot is asked")) as unknown as typeof fetch;
  assert.match(await reason("pat-na1-••••••", unasked), /hidden form/);
  assert.match(missingHubspotScopes(["crm.objects.users.read"])!, /users/);
  assert.doesNotMatch(missingHubspotScopes([])!, /users/);
});

test("validateClayApiKey uses the non-spending /me endpoint and never leaks rejection bodies", async () => {
  let requestUrl = "";
  let requestHeaders: HeadersInit | undefined;
  const ok = await validateClayApiKey("clay-secret", (async (input, init) => {
    requestUrl = String(input);
    requestHeaders = init?.headers;
    return jsonResponse({ workspace: { id: 230552 } });
  }) as typeof fetch);
  assert.equal(requestUrl, "https://api.clay.com/public/v0/me");
  assert.equal((requestHeaders as Record<string, string>)["clay-api-key"], "clay-secret");
  assert.equal(ok.ok, true);
  assert.equal(ok.workspaceId, "230552");

  const bad = await validateClayApiKey(
    "clay-secret",
    (async () => new Response("reflected clay-secret", { status: 401 })) as typeof fetch,
  );
  assert.equal(bad.ok, false);
  assert.match(bad.detail, /HTTP 401/);
  assert.doesNotMatch(bad.detail, /clay-secret|reflected/);
});

test("cli login/logout manage stored credentials without any web flow", async () => {
  const dir = mkdtempSync(join(tmpdir(), "fsgtm-cli-auth-"));
  try {
    const env: Record<string, string | undefined> = { ...process.env, FSGTM_HOME: dir };
    delete env.HUBSPOT_ACCESS_TOKEN;
    // Logins spawn a real process so the secret really arrives on stdin; the
    // rest runs in-process. HubSpot calls go to a closed local port, not the internet.
    const login = (args: string[], input: string) =>
      spawnSync(
        process.execPath,
        ["--experimental-strip-types", "engine/src/bin.ts", ...args],
        { cwd: repoRoot, encoding: "utf8", env: env as NodeJS.ProcessEnv, input },
      );
    const run = (args: string[]) =>
      cli(args, { FSGTM_HOME: dir, HUBSPOT_ACCESS_TOKEN: undefined, HUBSPOT_API_BASE_URL: "http://127.0.0.1:65535" });

    // The secret is piped on stdin — never passed as an argv flag.
    const hubspotLogin = login(["login", "hubspot", "--private-token", "--no-validate"], "pat-cli-test\n");
    assert.equal(hubspotLogin.status, 0, hubspotLogin.stderr);
    const stored = JSON.parse(readFileSync(join(dir, "credentials.json"), "utf8"));
    assert.equal(stored.providers.hubspot.accessToken, "pat-cli-test");

    // Passing the secret as a flag is rejected outright.
    const argvSecret = await run(["login", "hubspot", "--private-token", "--token", "leaky", "--no-validate"]);
    assert.equal(argvSecret.status, 1);
    assert.match(argvSecret.stderr, /no longer accepts a value on the command line/);

    // The stored login is picked up by provider commands (no env var set):
    // hubspot fetch fails fast against no network, but it must get past
    // credential resolution — i.e. not the "No HubSpot credentials" error.
    const audit = await run(["audit", "--provider", "hubspot"]);
    assert.equal(audit.status, 1);
    assert.doesNotMatch(audit.stderr, /No HubSpot credentials/);

    const logout = await run(["logout", "hubspot"]);
    assert.equal(logout.status, 0, logout.stderr);
    assert.equal(existsSync(join(dir, "credentials.json")), false);

    const auditAfter = await run(["audit", "--provider", "hubspot"]);
    assert.equal(auditAfter.status, 1);
    assert.match(auditAfter.stderr, /No HubSpot credentials/);

    const clayLogin = login(["login", "clay", "--no-validate"], "clay-cli-test\n");
    assert.equal(clayLogin.status, 0, clayLogin.stderr);
    const withClay = JSON.parse(readFileSync(join(dir, "credentials.json"), "utf8"));
    assert.equal(withClay.providers.clay.accessToken, "clay-cli-test");
    const clayArgvSecret = await run(["login", "clay", "--api-key", "leaky", "--no-validate"]);
    assert.equal(clayArgvSecret.status, 1);
    assert.match(clayArgvSecret.stderr, /no longer accepts a value on the command line/);
    assert.equal((await run(["logout", "clay"])).status, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * @param {{ restart?: () => Promise<void>, backupRestore?: () => Promise<void>, setupCode?: () => string, readOnly?: boolean }} [options]
 */
export async function verifyDeployment(site, backend = `${site}/convex`, bootstrapOwner = false, env = {
  SELFHOST_SMOKE_EMAIL: process.env.SELFHOST_SMOKE_EMAIL,
  SELFHOST_SMOKE_PASSWORD: process.env.SELFHOST_SMOKE_PASSWORD,
  SELFHOST_SETUP_CODE: process.env.SELFHOST_SETUP_CODE,
}, options = {}) {
  const { restart, backupRestore, setupCode, readOnly = false } = options;
  assert.ok(!readOnly || !(bootstrapOwner || restart || backupRestore), "--read-only cannot be combined with owner setup, restart, or backup and restore");
  console.log("Email configuration note: outbound email requires CONVEX_PUBLIC_SITE_URL on a dedicated HTTPS origin serving the Convex HTTP endpoints; the default /convex-site proxy cannot serve trusted unsubscribe links. This smoke check does not verify email delivery.");
  const start = performance.now();
  const check = async (name, run) => {
    const at = performance.now();
    try {
      const value = await run();
      console.log(`PASS ${name} (${((performance.now() - at) / 1000).toFixed(2)}s)`);
      return value;
    } catch (error) {
      console.error(`FAIL ${name}`);
      throw error;
    }
  };
  const origin = new URL(site);
  assert.ok(origin.protocol === "https:" || (origin.protocol === "http:" && ["localhost", "127.0.0.1"].includes(origin.hostname)), "Use HTTPS, or HTTP on localhost");
  assert.equal(origin.origin, site, "Pass the site origin without a trailing slash or path");
  const backendUrl = new URL(backend);
  assert.ok(backendUrl.protocol === "https:" || (backendUrl.protocol === "http:" && ["localhost", "127.0.0.1"].includes(backendUrl.hostname)), "Use a secure backend URL");
  assert.ok(!backendUrl.username && !backendUrl.password && !backendUrl.search && !backendUrl.hash, "Backend URL must not contain credentials, query, or fragment");
  const generated = bootstrapOwner && !env.SELFHOST_SMOKE_EMAIL && !env.SELFHOST_SMOKE_PASSWORD;
  const email = generated ? `owner-${randomUUID().slice(0, 8)}@selfhost.invalid` : env.SELFHOST_SMOKE_EMAIL;
  const password = generated ? randomUUID() + randomUUID() : env.SELFHOST_SMOKE_PASSWORD;
  assert.ok(email && password, "Set SELFHOST_SMOKE_EMAIL and SELFHOST_SMOKE_PASSWORD to an installation owner's credentials, or pass --bootstrap-owner on a fresh install");
  if (generated) console.log(`Bootstrapping throwaway owner ${email}; the password is not saved, so use this only on a test install`);
  const request = (url, options = {}) => fetch(url, { ...options, redirect: "error", signal: AbortSignal.timeout(30_000) });
  let token;
  const convex = async (kind, path, args = {}) => {
    const response = await request(`${backend}/api/${kind}`, {
      method: "POST", headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify({ path, args, format: "json" }),
    });
    assert.equal(response.status, 200, `Backend HTTP failure at ${path}`);
    const result = await response.json();
    assert.equal(result.status, "success", `Backend function failed at ${path}`);
    return result.value;
  };
  await check("health: app and backend reachable, demo access off", async () => {
    const version = await request(`${site}/api/public/version`);
    assert.equal(version.status, 200, "Version endpoint unavailable");
    assert.equal((await version.json()).environment, "selfhost", "Set APP_ENVIRONMENT=selfhost on the Next app");
    assert.equal(await convex("query", "users:me"), null, "Anonymous demo access must be off");
  });
  await check("/sign-in serves HTML", async () => {
    const response = await request(`${site}/sign-in`);
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type") ?? "", /text\/html/);
    assert.match(await response.text(), /<html/i);
  });
  const auth = (body, cookie) => request(`${site}/api/local-auth`, {
    method: "POST", headers: { Origin: site, "Content-Type": "application/json", ...(cookie ? { Cookie: cookie } : {}) },
    body: JSON.stringify(body),
  });
  let cookie;
  let failed = false;
  try {
    const owner = await check(bootstrapOwner ? "first owner registration and local sign-in" : "owner local sign-in", async () => {
      if (bootstrapOwner) {
        const code = env.SELFHOST_SETUP_CODE || setupCode?.();
        assert.ok(code, "Set SELFHOST_SETUP_CODE to the setup code in the install's logs, or pass --restart-container to read it from the container");
        const details = { kind: "register", email, password, name: "Installation owner", workspaceName: "My workspace" };
        assert.equal((await auth({ ...details, email: `not-${email}`, setupCode: "WRONG-SETUP-CODE0" })).status, 403, "A first owner registered without the setup code");
        const registration = await auth({ ...details, setupCode: code });
        assert.equal(registration.status, 200, "First owner setup failed. On an existing install omit --bootstrap-owner");
        cookie = registration.headers.get("set-cookie")?.split(";")[0];
        assert.ok(cookie, "Registration must set a session cookie");
        assert.equal((await auth({ ...details, email: `second-${email}`, setupCode: code })).status, 400, "A second owner registered after setup");
        assert.equal((await auth({ kind: "sign-out" }, cookie)).status, 200);
      }
      const login = await auth({ kind: "sign-in", email, password });
      assert.equal(login.status, 200, "Owner sign-in failed");
      cookie = login.headers.get("set-cookie")?.split(";")[0];
      assert.ok(cookie, "Sign-in must set a session cookie");
      const session = await request(`${site}/api/local-auth`, { headers: { Cookie: cookie } });
      assert.equal(session.status, 200, "Session endpoint failed");
      ({ token } = await session.json());
      assert.equal(typeof token, "string", "Session must mint a token");
      const user = await convex("query", "users:me");
      assert.equal(user.email, email.trim().toLowerCase());
      assert.equal(user.role, "admin");
      return user;
    });
    await check("authenticated dashboard and WebSocket", async () => {
      const dashboard = await request(`${site}/dashboard`, { headers: { Cookie: cookie } });
      assert.equal(dashboard.status, 200);
      await dashboard.arrayBuffer();
      const ws = new WebSocket(`${backend.replace(/^http/, "ws")}/api/1.31.7/sync`);
      await new Promise((resolve, reject) => {
        const timeout = setTimeout(() => { ws.close(); reject(new Error("WebSocket upgrade timed out")); }, 15_000);
        ws.addEventListener("open", () => { clearTimeout(timeout); ws.close(); resolve(); }, { once: true });
        ws.addEventListener("error", () => { clearTimeout(timeout); reject(new Error("WebSocket upgrade failed")); }, { once: true });
      });
    });
    if (readOnly) {
      await check("deal pipelines readable", async () => assert.ok(Array.isArray(await convex("query", "pipelines:list"))));
      await check("account register readable", async () => {
        const page = await convex("action", "objects:list", { object: "account", limit: 1 });
        assert.ok(Array.isArray(page.rows));
      });
    } else {
      const verifyPersistence = async (verifyRecords) => {
        const persisted = (name, interrupt) => check(`${name}: health, session, owner, company, person and deal persist`, async () => {
          await interrupt();
          const session = await request(`${site}/api/local-auth`, { headers: { Cookie: cookie } });
          assert.equal(session.status, 200, "Session must survive restart");
          ({ token } = await session.json());
          assert.equal(typeof token, "string");
          assert.equal((await convex("query", "users:me"))._id, owner._id);
          await verifyRecords();
        });
        if (restart) await persisted("container restart", restart);
        if (backupRestore) await persisted("backup and restore", backupRestore);
      };
      await verifyCrmWrites(convex, check, verifyPersistence);
    }
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    if (cookie) {
      try {
        await check("local sign-out", async () => assert.equal((await auth({ kind: "sign-out" }, cookie)).status, 200));
      } catch (error) {
        if (!failed) throw error;
      }
    }
  }
  console.log(`PASS verification complete (${((performance.now() - start) / 1000).toFixed(2)}s)`);
}

async function waitForTimeline(read, ready, message) {
  const deadline = Date.now() + 30_000;
  do {
    const timeline = await read().catch(() => null);
    if (timeline && ready(timeline)) return;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  } while (Date.now() < deadline);
  throw new Error(message);
}

async function verifyCrmWrites(convex, check, verifyPersistence) {
  const marker = `selfhost-smoke-${randomUUID()}`;
  const companyName = `Verification company ${marker}`;
  const personName = `Verification person ${marker}`;
  const dealName = `Verification deal ${marker}`;
  const cleanup = [];
  const company = (id) => convex("action", "records:get", { id });
  const deal = (dealId) => convex("query", "deals:get", { dealId });

  const archiveRegister = async (object, id) => {
    const result = await convex("action", "records:bulkRegister", { object, op: "delete", ids: [id], batchKey: `${marker}-archive-${object}` });
    assert.equal(result.results.find((row) => row.streamId === id)?.result.status, "applied");
  };

  let failed = false;
  try {
    const companyId = await check("company create and read back", async () => {
      const result = await convex("action", "records:upsert", { object: "account", accounts: [{ domain: `${marker}.example.test`, name: companyName }], idempotencyKey: `${marker}-company` });
      const [id] = result.ids;
      if (id) cleanup.push(["company", async () => {
        await archiveRegister("account", id);
        const active = await convex("action", "objects:list", { object: "account", filter: [{ field: "id", op: "eq", value: id }], limit: 1 });
        assert.equal(active.rows.length, 0, "Company still appears in the active register");
      }]);
      assert.equal(result.upserted, 1);
      assert.equal(result.ids.length, 1);
      assert.equal((await company(id)).account.name, companyName);
      return id;
    });
    const personId = await check("person create and read back", async () => {
      const result = await convex("action", "records:upsert", { object: "contact", contacts: [{ fullName: personName, email: `${marker}@example.test`, accountId: companyId }], idempotencyKey: `${marker}-person` });
      const [id] = result.ids;
      if (id) cleanup.push(["person", async () => {
        await archiveRegister("contact", id);
        assert.ok(!(await company(companyId)).contacts.some((contact) => contact.id === id));
      }]);
      assert.equal(result.upserted, 1);
      assert.equal(result.ids.length, 1);
      const person = (await company(companyId)).contacts.find((contact) => contact.id === id);
      assert.equal(person?.fullName, personName);
      assert.equal(person.accountId, companyId);
      return id;
    });
    await check("note shows on the company timeline", async () => {
      const timeline = () => convex("action", "activityTargets:forRecord", { object: "account", id: companyId });
      const note = await convex("action", "activityTargets:logScoped", { object: "note", values: { body: `Verification note ${marker}` }, targets: [{ object: "account", id: companyId }] });
      const hasNote = (value) => value.activities.some((activity) => activity.id === note.streamId);
      if (note.streamId) cleanup.push(["note", async () => {
        const removal = await convex("mutation", "objects:remove", { object: "note", streamId: note.streamId });
        assert.equal(removal.status, "applied");
        await waitForTimeline(timeline,
          (value) => value.projectedThrough[removal.shard] >= removal.seq && !hasNote(value),
          "The note archive did not reach the company timeline within 30 s");
      }]);
      assert.equal(note.status, "applied", "Saving the note failed");
      await waitForTimeline(timeline, hasNote, "The note did not reach the company timeline within 30 s: the record service cannot read the ledger");
    });
    const dealId = await check("deal create and read back", async () => {
      const [pipeline] = await convex("query", "pipelines:list");
      assert.ok(pipeline?.stages.length, "At least one deal stage required");
      const result = await convex("action", "deals:createScoped", { name: dealName, companyId, amount: 12300, currency: "USD", closeDate: "2030-12-31", stage: pipeline.stages[0].value, pipelineId: pipeline.id });
      cleanup.push(["deal", async () => {
        const removal = await convex("mutation", "objects:remove", { object: "deal", streamId: result.streamId });
        assert.equal(removal.status, "applied");
        const archived = await deal(result.dealId);
        assert.ok(archived === null || typeof archived.archivedAt === "number");
      }]);
      const saved = await deal(result.dealId);
      assert.equal(saved.name, dealName);
      assert.equal(saved.companyId, companyId);
      assert.equal(saved.amount, 12300);
      return result.dealId;
    });
    await verifyPersistence(async () => {
      const saved = await company(companyId);
      assert.equal(saved.account.name, companyName);
      assert.equal(saved.contacts.find((person) => person.id === personId)?.fullName, personName);
      const savedDeal = await deal(dealId);
      assert.equal(savedDeal.name, dealName);
      assert.equal(savedDeal.companyId, companyId);
      assert.equal(savedDeal.amount, 12300);
    });
  } catch (error) {
    failed = true;
    console.error(`CRM write check failed for ${marker}`);
    throw error;
  } finally {
    const failures = [];
    for (const [name, archive] of cleanup.reverse()) {
      try {
        await check(`archive and verify test ${name}`, archive);
      } catch (error) {
        failures.push(name);
        console.error(`Could not verify archive of test ${name} (${marker}): ${error.message}`);
      }
    }
    if (failures.length && !failed) throw new Error(`Cleanup incomplete for ${marker}: ${failures.join(", ")}`);
  }
}

function dockerOn(container, sshHost) {
  assert.match(container, /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/, "Pass a container name or ID");
  if (sshHost) assert.match(sshHost, /^[a-zA-Z0-9_][a-zA-Z0-9_.@-]*$/, "Pass an SSH host or configured SSH alias");
  return (...args) => execFileSync(sshHost ? "ssh" : "docker", sshHost ? ["-o", "BatchMode=yes", "--", sshHost, "docker", ...args] : args,
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 90_000 }).trim();
}

/** Reads the first owner's setup code from the container, without printing it. */
export const containerSetupCode = (container, sshHost) => () => dockerOn(container, sshHost)("exec", container, "node", "scripts/selfhost/setup-code.mjs");

export function containerRestart(container, sshHost, site) {
  const docker = dockerOn(container, sshHost);
  return async () => {
    const inspect = () => JSON.parse(docker("inspect", container))[0];
    assert.ok(inspect().Config.Env.includes(`SITE_URL=${site}`), "Restart container SITE_URL must match the verified origin");
    docker("restart", "--time", "40", container);
    const deadline = Date.now() + 600_000;
    while (Date.now() < deadline) {
      const { State: state } = inspect();
      assert.equal(state.Running, true, "Container exited after restart");
      if (state.Health?.Status === "healthy") return;
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    throw new Error("Container did not become healthy within ten minutes");
  };
}

// Takes a backup as Canon does every day, and brings it back over the running install. Run from the Compose checkout.
export function composeBackupRestore(site) {
  return async () => {
    const docker = (...args) => execFileSync("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] }).trim();
    const container = docker("compose", "ps", "-q", "canoncrm");
    assert.ok(container, "No running canoncrm service in this checkout's Compose project");
    const { Config, Mounts } = JSON.parse(docker("inspect", container))[0];
    assert.ok(Config.Env.includes(`SITE_URL=${site}`), "The Compose container's SITE_URL must match the verified origin");
    const folder = Mounts.find((mount) => mount.Destination === "/backups")?.Source;
    assert.ok(folder, "Nothing is mounted at /backups in the container");
    const said = docker("compose", "exec", "-T", "canoncrm", "node", "scripts/selfhost/backup.mjs", "--now");
    const name = /canon-daily-\S+\.tar\.gz/.exec(said)?.[0];
    assert.ok(name, `The backup said: ${said}`);
    console.log(said.replace(/^/gm, "  "));
    execFileSync("sh", ["scripts/selfhost/restore.sh", join(folder, name)], { stdio: ["ignore", "ignore", "inherit"] });
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const usage = "Usage: node scripts/selfhost/verify.mjs <site-url> [backend-url] [--read-only | --bootstrap-owner] [--restart-container <name> [--ssh <host>]] [--backup-restore]";
  try {
    const args = process.argv.slice(2);
    if (args.length === 1 && ["--help", "-h"].includes(args[0])) {
      console.log(usage);
    } else {
      const positional = [];
      let bootstrapOwner = false, backupRestore = false, readOnly = false, container, sshHost;
      for (let i = 0; i < args.length; i++) {
        if (args[i] === "--bootstrap-owner") bootstrapOwner = true;
        else if (args[i] === "--read-only") readOnly = true;
        else if (args[i] === "--backup-restore") backupRestore = true;
        else if (["--restart-container", "--ssh"].includes(args[i])) {
          const flag = args[i];
          const value = args[++i];
          assert.ok(value && !value.startsWith("-"), `Missing value for ${flag}`);
          if (flag === "--ssh") sshHost = value;
          else container = value;
        } else {
          assert.ok(!args[i].startsWith("-"), "Unknown verification option");
          positional.push(args[i]);
        }
      }
      assert.ok(positional.length <= 2, "Pass site URL and optional backend URL");
      assert.ok(!sshHost || container, "--ssh requires --restart-container");
      const site = positional[0] ?? process.env.SITE_URL;
      if (!site) {
        console.error(usage);
        process.exitCode = 1;
      } else {
        await verifyDeployment(site, positional[1] ?? (positional[0] ? `${site}/convex` : process.env.NEXT_PUBLIC_CONVEX_URL ?? `${site}/convex`), bootstrapOwner, process.env,
          { restart: container ? containerRestart(container, sshHost, site) : undefined, backupRestore: backupRestore ? composeBackupRestore(site) : undefined,
            setupCode: container ? containerSetupCode(container, sshHost) : undefined, readOnly });
      }
    }
  } catch (error) { console.error(`FAIL verification: ${error.message}`); process.exitCode = 1; }
}

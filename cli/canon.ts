#!/usr/bin/env node
/**
 * canon — a thin CLI over Canon's hosted MCP endpoint (<url>/mcp).
 *
 * All logic lives in the app; this only authenticates and calls tools.
 *   - `canon login` runs the MCP OAuth flow (discovery, dynamic client
 *     registration, PKCE) in the browser with a loopback redirect, then keeps
 *     and refreshes the tokens in ~/.canon/credentials.json (0600).
 *   - A self-hosted Canon has no OAuth: `canon login` pairs this machine
 *     instead (pairDevice) and keeps the paired CLI token in the same file.
 *   - Headless agents set CANON_TOKEN to a paired CLI token instead.
 */
import { spawn } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { renameSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { homedir, hostname } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { UnauthorizedError, type OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import { StreamableHTTPClientTransport, StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { OAuthClientInformationMixed, OAuthClientMetadata, OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";
import { exportWorkspace, httpTransport, readArchive, tarFileSink, verifyWorkspace, type LedgerPositionReport, type SectionCheck } from "./workspaceArchive.ts";
import { httpImportTransport, ImportRefusedError, importWorkspace, printImportReport } from "./workspaceImport.ts";

const DEFAULT_URL = "https://canoncrm.com";
const CALLBACK_PORT = Number(process.env.CANON_CALLBACK_PORT ?? 8976);
const VERSION = "0.1.0";
const PAIRED_AGENTS = "Settings > Agents and API > Paired agents";

type Stored = { client?: OAuthClientInformationMixed; tokens?: OAuthTokens; verifier?: string; cliToken?: string };
type CredentialFile = Record<string, Stored>;

function credentialsPath() {
  const dir = process.env.CANON_HOME ?? join(homedir(), ".canon");
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  return join(dir, "credentials.json");
}

function readCredentials(): CredentialFile {
  try {
    return JSON.parse(readFileSync(credentialsPath(), "utf8")) as CredentialFile;
  } catch {
    return {};
  }
}

function updateCredentials(base: string, patch: (s: Stored) => Stored | undefined) {
  const all = readCredentials();
  const next = patch(all[base] ?? {});
  if (next) all[base] = next;
  else delete all[base];
  const path = credentialsPath();
  const pending = `${path}.${randomBytes(16).toString("hex")}.tmp`;
  try {
    writeFileSync(pending, JSON.stringify(all, null, 2), { mode: 0o600, flag: "wx" });
    renameSync(pending, path);
  } finally {
    rmSync(pending, { force: true });
  }
}

function browserUrl(url: string) {
  const target = new URL(url);
  if ((target.protocol !== "https:" && target.protocol !== "http:") || target.username || target.password) {
    throw new Error("Browser URL must use HTTP or HTTPS without credentials.");
  }
  return target;
}

function openBrowser(url: string) {
  const target = browserUrl(url);
  if (existsSync("/.dockerenv") || (process.platform === "linux" && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY)) return;
  const cmd = process.platform === "darwin" ? "open" : process.platform === "win32" ? "rundll32.exe" : "xdg-open";
  const args = process.platform === "win32" ? ["url.dll,FileProtocolHandler", target.href] : ["--", target.href];
  try {
    // A server without a browser (no xdg-open) fails the spawn asynchronously; the link is printed either way.
    const launch = (arguments_: string[]) => spawn(cmd, arguments_, { stdio: "ignore", detached: true });
    const child = launch(args);
    child.on("error", () => {}).unref();
    // Older xdg-open versions reject "--". The validated URL starts with http(s), so it cannot be an option.
    if (process.platform === "linux") child.on("exit", (code) => {
      if (code === 1) launch([target.href]).on("error", () => {}).unref();
    });
  } catch {
    // Printed below as a fallback.
  }
}

class CliOAuthProvider implements OAuthClientProvider {
  private readonly nonce = randomBytes(32).toString("hex");
  private base: string;
  private onAuthorize: (url: URL) => void;
  constructor(base: string, onAuthorize: (url: URL) => void) {
    this.base = base;
    this.onAuthorize = onAuthorize;
  }
  state() {
    return this.nonce;
  }
  get redirectUrl() {
    return `http://127.0.0.1:${CALLBACK_PORT}/callback`;
  }
  get clientMetadata(): OAuthClientMetadata {
    return {
      client_name: "Canon CLI",
      redirect_uris: [this.redirectUrl],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    };
  }
  clientInformation() {
    return readCredentials()[this.base]?.client;
  }
  saveClientInformation(client: OAuthClientInformationMixed) {
    updateCredentials(this.base, (s) => ({ ...s, client }));
  }
  tokens() {
    return readCredentials()[this.base]?.tokens;
  }
  saveTokens(tokens: OAuthTokens) {
    updateCredentials(this.base, (s) => ({ ...s, tokens }));
  }
  redirectToAuthorization(url: URL) {
    this.onAuthorize(url);
  }
  saveCodeVerifier(verifier: string) {
    updateCredentials(this.base, (s) => ({ ...s, verifier }));
  }
  codeVerifier() {
    const v = readCredentials()[this.base]?.verifier;
    if (!v) throw new Error("No PKCE verifier saved; run `canon login` again.");
    return v;
  }
}

export function oauthCallbackResult(requestUrl: string, expectedState: string) {
  const url = new URL(requestUrl, "http://127.0.0.1");
  const state = Buffer.from(url.searchParams.get("state") ?? "");
  const expected = Buffer.from(expectedState);
  if (url.pathname !== "/callback") return { status: 404, message: "Not found" };
  if (state.length !== expected.length || !timingSafeEqual(state, expected)) {
    return { status: 400, message: "Invalid OAuth state" };
  }
  const code = url.searchParams.get("code");
  if (!code || url.searchParams.has("error")) return { status: 400, message: "Authorization failed", denied: true };
  return { status: 200, message: "Canon CLI is signed in. You can close this tab.", code };
}

/** Waits for the OAuth redirect on the loopback port and returns the code. */
function awaitCallback(expectedState: string): { server: Server; code: Promise<string> } {
  let resolve!: (code: string) => void;
  let reject!: (error: Error) => void;
  const code = new Promise<string>((res, rej) => { resolve = res; reject = rej; });
  const server = createServer((req, res) => {
    const headers = {
      "Content-Type": "text/plain; charset=utf-8",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'",
      "Cache-Control": "no-store",
    };
    if (req.method !== "GET") return void res.writeHead(405, headers).end();
    try {
      const result = oauthCallbackResult(req.url ?? "/", expectedState);
      res.writeHead(result.status, headers).end(result.message);
      if (result.code) resolve(result.code);
      else if (result.denied) reject(new Error(result.message));
    } catch {
      res.writeHead(400, headers).end("Invalid callback URL");
    }
  });
  server.on("error", reject);
  server.listen(CALLBACK_PORT, "127.0.0.1");
  const timeout = setTimeout(() => reject(new Error("OAuth callback timed out.")), 5 * 60_000);
  server.on("close", () => clearTimeout(timeout));
  // Listening may fail before the transport has returned its authorization challenge.
  void code.catch(() => {});
  return { server, code };
}

/** Whether `base` signs MCP clients in with OAuth. A self-hosted Canon advertises none: its /mcp takes paired CLI tokens. */
async function offersOAuth(base: string, fetchImpl: typeof fetch = fetch): Promise<boolean> {
  try {
    return (await fetchImpl(`${base}/.well-known/oauth-protected-resource/mcp`)).ok;
  } catch {
    return true;
  }
}

type Pairing = { deviceCode: string; userCode: string; verificationUrl: string; expiresInSeconds: number; intervalSeconds: number };

/**
 * Pair this machine with `base` through its device flow (src/app/api/cli/auth): show the approval page and its code,
 * wait while a signed-in member approves it, then keep the token in the credentials file. The token is never printed.
 */
export async function pairDevice(base: string, io: { fetchImpl?: typeof fetch; open?: (url: string) => void; wait?: (ms: number) => Promise<void>; log?: (line: string) => void } = {}): Promise<void> {
  const { fetchImpl = fetch, open = openBrowser, wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms)), log = console.error } = io;
  const post = async <T>(path: string, body: Record<string, unknown>): Promise<T> => {
    const response = await fetchImpl(`${requestBase(base)}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    if (!response.ok) throw new Error(`${base}${path} answered HTTP ${response.status}.`);
    return (await response.json()) as T;
  };
  const requesterLabel = `canon CLI on ${hostname()}`.slice(0, 120);
  const pairing = await post<Pairing>("/api/cli/auth/start", { requesterLabel });
  const verificationUrl = browserUrl(pairing.verificationUrl);
  const publicUrl = new URL(base);
  if (base !== process.env.CANON_INTERNAL_URL || process.env.SITE_URL) {
    verificationUrl.protocol = publicUrl.protocol;
    verificationUrl.hostname = publicUrl.hostname;
    verificationUrl.port = publicUrl.port;
  }
  log(`Sign in as a member who can manage API tokens. The agent will act as that member.\n  ${verificationUrl.href}\nCompare code ${pairing.userCode} and device "${requesterLabel}" with the page. Approve only the login you started. Deny any mismatch.`);
  open(verificationUrl.href);
  for (const deadline = Date.now() + pairing.expiresInSeconds * 1000; Date.now() < deadline;) {
    await wait(pairing.intervalSeconds * 1000);
    const poll = await post<{ status: string; cliToken?: string }>("/api/cli/auth/poll", { deviceCode: pairing.deviceCode });
    if (poll.status === "approved" && poll.cliToken) return updateCredentials(base, () => ({ cliToken: poll.cliToken }));
    if (poll.status !== "pending") throw new Error(`The pairing was ${poll.status}. Run \`canon login\` again.`);
  }
  throw new Error("The pairing expired before anyone approved it. Run `canon login` again.");
}

export function requestBase(base: string): string {
  const publicBase = base.replace(/\/+$/, "");
  const internal = process.env.CANON_INTERNAL_URL?.replace(/\/+$/, "");
  const site = process.env.SITE_URL?.replace(/\/+$/, "");
  if (!internal || (publicBase !== internal && (!site || publicBase !== site))) return publicBase;
  if (internal === "http://127.0.0.1:3000" && /^\d{1,5}$/.test(process.env.PORT ?? "")) {
    return `http://127.0.0.1:${process.env.PORT}`;
  }
  return internal;
}

function baseUrl(flags: Map<string, string>) {
  // SITE_URL is the install's public address inside its own container (where CANON_INTERNAL_URL is set). Elsewhere it
  // is some other program's variable, and never chooses which Canon the CLI talks to.
  const own = process.env.CANON_INTERNAL_URL ? process.env.SITE_URL || process.env.CANON_INTERNAL_URL : undefined;
  return (flags.get("--url") ?? process.env.CANON_URL ?? own ?? DEFAULT_URL).replace(/\/+$/, "");
}

/** A failed connection in terms of what to do next: the transport's own message is "Error POSTing to endpoint:" and nothing else. */
function connectionError(endpoint: URL, error: unknown): Error {
  const code = error instanceof StreamableHTTPError ? error.code : undefined;
  if (code === 401 || code === 403) return new Error(`${endpoint.origin} refused the token (HTTP ${code}). Run \`canon login\`, or pair a new CLI token for CANON_TOKEN.`);
  if (code === 404) return new Error(`No Canon MCP endpoint at ${endpoint.href} (HTTP 404). Check --url or CANON_URL; a hosted-mode server needs MCP_REMOTE_ENABLED=true.`);
  if (code !== undefined) return new Error(`${endpoint.href} answered HTTP ${code}. Retry once; if it fails again, check the server's logs.`);
  const cause = error instanceof Error ? (error.cause as { code?: string } | undefined)?.code ?? error.message : String(error);
  if (/ECONNREFUSED|ENOTFOUND|fetch failed|EAI_AGAIN/.test(cause)) return new Error(`Could not reach ${endpoint.origin} (${cause}). Check --url or CANON_URL and that the server is running.`);
  return error instanceof Error ? error : new Error(String(error));
}

async function connect(base: string, opts: { interactive: boolean }): Promise<Client> {
  const endpoint = new URL(`${requestBase(base)}/mcp`);
  try {
    return await connectTo(endpoint, base, opts);
  } catch (error) {
    throw connectionError(endpoint, error);
  }
}

async function connectTo(endpoint: URL, base: string, opts: { interactive: boolean }): Promise<Client> {
  const client = new Client({ name: "canon-cli", version: VERSION });
  const headless = process.env.CANON_TOKEN ?? readCredentials()[base]?.cliToken;
  if (headless) {
    await client.connect(new StreamableHTTPClientTransport(endpoint, { requestInit: { headers: { Authorization: `Bearer ${headless}` } } }));
    return client;
  }
  if (!opts.interactive && !readCredentials()[base]?.tokens) {
    throw new Error(`Not signed in to ${base}. Run \`canon login\` (or set CANON_TOKEN).`);
  }
  let callback: ReturnType<typeof awaitCallback> | null = null;
  const provider = new CliOAuthProvider(base, (url) => {
    if (!opts.interactive) throw new Error("Not signed in. Run `canon login` first (or set CANON_TOKEN).");
    browserUrl(url.href);
    callback ??= awaitCallback(provider.state());
    console.error(`Opening your browser to sign in to Canon:\n  ${url.href}`);
    openBrowser(url.href);
  });
  const transport = new StreamableHTTPClientTransport(endpoint, { authProvider: provider });
  try {
    await client.connect(transport);
    return client;
  } catch (error) {
    if (!(error instanceof UnauthorizedError) || !callback) {
      (callback as ReturnType<typeof awaitCallback> | null)?.server.close();
      throw error;
    }
    const pending: ReturnType<typeof awaitCallback> = callback;
    try {
      await transport.finishAuth(await pending.code);
    } finally {
      pending.server.close();
    }
    const retry = new Client({ name: "canon-cli", version: VERSION });
    await retry.connect(new StreamableHTTPClientTransport(endpoint, { authProvider: provider }));
    return retry;
  }
}

async function callTool(base: string, name: string, args: Record<string, unknown>) {
  const client = await connect(base, { interactive: false });
  try {
    const result = await client.callTool({ name, arguments: args });
    const text = (result.content as Array<{ type: string; text?: string }>).map((c) => c.text ?? "").join("\n");
    if (result.isError) {
      console.error(text);
      process.exitCode = 1;
      return;
    }
    console.log(text);
  } finally {
    await client.close();
  }
}

/** The export key from Settings > Workspace: CANON_EXPORT_KEY, or typed at a hidden prompt. Never an argument. */
async function exportKey(env = "CANON_EXPORT_KEY", label = "Export key"): Promise<string> {
  const fromEnv = process.env[env]?.trim();
  if (fromEnv) return fromEnv;
  if (!process.stdin.isTTY) throw new Error(`Set ${env} to the ${label.toLowerCase()} from Settings > Workspace.`);
  process.stderr.write(`${label} (from Settings > Workspace): `);
  process.stdin.setRawMode(true);
  process.stdin.resume();
  let key = "";
  try {
    for await (const chunk of process.stdin) {
      const text = String(chunk);
      if (text === "\u0003") throw new Error("Cancelled.");
      if (/[\r\n]/.test(text)) { key += text.split(/[\r\n]/)[0]; break; }
      key += text;
    }
  } finally {
    process.stdin.setRawMode(false);
    process.stdin.pause();
    process.stderr.write("\n");
  }
  return key.trim();
}

function printChecks(checks: SectionCheck[]) {
  const live = checks.some((c) => c.live !== undefined);
  const width = Math.max(7, ...checks.map((c) => c.section.length));
  console.log(`${"section".padEnd(width)}  ${"archive".padStart(9)}  ${"manifest".padStart(9)}${live ? `  ${"live".padStart(9)}` : ""}  status`);
  for (const c of checks) {
    console.log(`${c.section.padEnd(width)}  ${String(c.archive).padStart(9)}  ${String(c.manifest).padStart(9)}${live ? `  ${String(c.live ?? "").padStart(9)}` : ""}  ${c.problems.length ? c.problems.join("; ") : "ok"}`);
  }
}

function printLedgerPositions(report: LedgerPositionReport) {
  const { status, entries, distinctPositions, duplicatePositions, collidingEntries } = report;
  if (status === "inconclusive") {
    console.log("Ledger positions: inconclusive. The ledger section is missing or could not be checked in full.");
    console.log("Keep the original backup and verify a fresh export if available.");
    if (!duplicatePositions) return;
    console.log("Counts below cover only the readable entries.");
  } else {
    console.log(`Ledger positions: ${status}. Entries checked: ${entries}. Distinct positions: ${distinctPositions}.`);
    if (status === "clean") {
      console.log("No duplicate positions found in this archive. This does not check live lists or timelines.");
      return;
    }
  }
  console.log(`Warning: ${duplicatePositions} duplicate position${duplicatePositions === 1 ? "" : "s"}, ${collidingEntries} colliding entries by object and source:`);
  for (const { object, source, count } of report.breakdown) console.log(`  ${object} (${source}): ${count}`);
  console.log("Lists and timelines may omit saved activities or links. These counts cannot tell you which records are missing.");
  console.log("Keep the archive and back up the source workspace before recovery. Do not blindly replay the import.");
  console.log("Importing into a new workspace assigns new deal and activity IDs. It does not repair the source in place.");
}

async function workspaceCommand(base: string, sub: string | undefined, rest: string[], flags: Map<string, string>) {
  if (sub === "export") {
    const key = await exportKey();
    const started = Date.now();
    const transport = httpTransport(requestBase(base), key);
    const plan = await transport.plan();
    const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
    const out = flags.get("--out") ?? `canon-workspace-${exportSlug(plan.workspace.slug)}-${stamp}.tar`;
    const sink = tarFileSink(out);
    try {
      const manifest = await exportWorkspace(transport, sink).finally(() => sink.close());
      const rows = Object.values(manifest.sections).reduce((n, s) => n + s.count, 0);
      const { size } = statSync(out);
      console.log(`Exported ${manifest.workspace.name}: ${rows} rows in ${Object.keys(manifest.sections).length} sections, ${size} bytes, ${((Date.now() - started) / 1000).toFixed(1)} s.`);
      console.log(`  ${out}`);
      console.log("The archive holds your CRM data in plain form. Keep it as you would the workspace itself.");
    } catch (error) {
      rmSync(out, { force: true });
      throw error;
    }
    return;
  }
  if (sub === "verify") {
    if (!rest[0]) throw new Error("Usage: canon workspace verify <archive> [--url <url>]   (with CANON_EXPORT_KEY set, also compares live counts)");
    const files = readArchive(rest[0]);
    const key = process.env.CANON_EXPORT_KEY?.trim();
    const { checks, ok, ledger } = await verifyWorkspace(files, key ? httpTransport(requestBase(base), key) : undefined);
    printChecks(checks);
    console.log(ok ? "Archive verified." : "Archive does not match.");
    printLedgerPositions(ledger);
    if (!ok) process.exitCode = 1;
    return;
  }
  if (sub === "import") {
    // `--dry-run <archive>` parses as the flag's value.
    const dry = flags.get("--dry-run");
    const archive = rest[0] ?? (dry && dry !== "true" ? dry : undefined);
    if (!archive) throw new Error("Usage: canon workspace import [--dry-run] <archive>   (with CANON_IMPORT_KEY, or paste the import key when asked)");
    const files = readArchive(archive);
    const key = await exportKey("CANON_IMPORT_KEY", "Import key");
    try {
      const report = await importWorkspace(httpImportTransport(requestBase(base), key), files, { dryRun: dry !== undefined, log: (l) => console.log(l) });
      printImportReport(report);
      if (report.dryRun && (report.refusals.length || report.unmapped.length)) process.exitCode = 1;
    } catch (error) {
      if (error instanceof ImportRefusedError) { printImportReport(error.report); process.exitCode = 1; return; }
      throw error;
    }
    return;
  }
  throw new Error("Usage: canon workspace export [--out <path>] | canon workspace verify <archive> | canon workspace import [--dry-run] <archive>");
}

function parseArgs(text: string): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw new Error(`--args is not valid JSON (${error instanceof Error ? error.message : String(error)}). Pass an object, e.g. --args '{"action":"list"}', or --args @file.json.`);
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("--args must be a JSON object, e.g. --args '{\"action\":\"list\"}'.");
  return value as Record<string, unknown>;
}

function mcpConfig(base: string, token: string): string {
  const url = `${base}/mcp`;
  return `Keep tokens out of commands, chat, logs and shared files. Use private user configuration only.

Cursor (~/.cursor/mcp.json) and other mcpServers clients
${JSON.stringify({ mcpServers: { canon: { url, headers: { Authorization: `Bearer ${token}` } } } }, null, 2)}

Claude Code (~/.claude.json)
Merge the canon entry above into your user mcpServers. Add "type": "http" beside "url".

Codex (~/.codex/config.toml)
Supply CANON_TOKEN through the private environment that launches Codex.

[mcp_servers.canon]
url = ${JSON.stringify(url)}
bearer_token_env_var = "CANON_TOKEN"

Reconnect your client and call canon_whoami. Check the member, role and workspace before making changes.`;
}

const USAGE = `canon ${VERSION} — Canon from the command line (talks to <url>/mcp)

  canon login [--url <url>]            sign in through the browser (OAuth), or pair with a self-hosted Canon
  canon mcp-config [--url <url>] [--show-token]   hide the token unless explicitly included in private JSON
  canon logout [--url <url>]
  canon whoami
  canon deals [--name <text>] [--limit <n>]
  canon deal <dealId> [--known-at <ms>] [--valid-at <ms>]
  canon receipts <dealId> <field>
  canon propose --in <batch.json>      propose facts for review
  canon status <batchId>
  canon review                         facts awaiting review, contested fields
  canon audit [--rule <id>]
  canon plans [<planId>] [--status <s>]
  canon automations <list|get|check|propose|proposals|runs|dry_run|matches_now> [--args <json>]
                                       automation rules; propose waits for an admin to approve it
  canon records <create|update|archive|restore> [--args <json>]   bulk ledger edits, at most 25 records
  canon integrations <list_runs|stop_sync> [--args <json>]   inspect and stop provider sync work
  canon tam <action> [--args <json>]   TAM segments, jobs and recommendation acceptance
  canon audiences <action> [--args <json>]   audiences and filtered contact CSV exports
  canon csv-upload <generate_url|claim> [--args <json>]   upload preparation; imports no records
  canon workspace export [--out <path>]   export the whole workspace to an archive (an admin's export key)
  canon workspace verify <archive>     check archive integrity and duplicate ledger positions offline
                                       set CANON_EXPORT_KEY to compare live counts too
  canon workspace import [--dry-run] <archive>   import an archive into a new, empty workspace (an admin's import key)
  canon tools                          list every hosted tool
  canon call <tool> [--args <json>]    call any hosted tool; --args @file.json reads a file
                                       e.g. canon call canon_research --args '{"action":"start","args":{"domain":"acme.com"}}'
  canon call canon_call --args <json>   run a record's method (merge, linkAccount, setRole, findPeople, ...);
                                       canon call canon_describe_object --args '{"object":"deal"}' lists them, e.g.
                                       canon call canon_call --args '{"object":"deal","id":"<stream id>","method":"roles"}'

Environment: CANON_URL (default ${DEFAULT_URL}; inside a self-hosted container, its SITE_URL);
CANON_INTERNAL_URL overrides the request address only; CANON_HOME sets the credentials directory; CANON_TOKEN to use a paired CLI
token instead of OAuth (headless agents); CANON_EXPORT_KEY for workspace export and verify; CANON_IMPORT_KEY for import.`;

function parse(argv: string[]) {
  const positional: string[] = [];
  const flags = new Map<string, string>();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("--")) { flags.set(a, next); i++; } else flags.set(a, "true");
    } else positional.push(a);
  }
  return { positional, flags };
}

/** `@path` reads the JSON from a file (large batches); anything else is the JSON itself. */
function readArgs(v: string) {
  return v.startsWith("@") ? readFileSync(v.slice(1), "utf8") : v;
}

function num(v: string | undefined) {
  if (v === undefined) return undefined;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`Expected a number, got ${v}`);
  return n;
}

export function exportSlug(slug: string): string {
  return slug.replace(/[^a-zA-Z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80) || "workspace";
}

export async function main(argv = process.argv.slice(2)) {
  const { positional: [command, ...rest], flags } = parse(argv);
  const base = baseUrl(flags);
  switch (command) {
    case undefined:
    case "help":
    case "--help":
      console.log(USAGE);
      return;
    case "--version":
    case "version":
      console.log(VERSION);
      return;
    case "login": {
      const paired = !(await offersOAuth(requestBase(base)));
      if (paired) await pairDevice(base);
      const client = await connect(base, { interactive: !paired });
      await client.close();
      console.log(paired ? `Paired with ${base}. Revoke access in ${PAIRED_AGENTS}.` : `Signed in to ${base}.`);
      if (paired) console.log("Using the same CLI and URL, run whoami to check your account, then mcp-config for client setup.");
      return;
    }
    case "mcp-config": {
      const showToken = flags.get("--show-token");
      if (showToken !== undefined && showToken !== "true") throw new Error("--show-token takes no value. Omit it to hide the token.");
      const token = process.env.CANON_TOKEN ?? readCredentials()[base]?.cliToken;
      if (!token) throw new Error(`No paired token for ${base}. Run canon login --url ${base} first.`);
      console.log(mcpConfig(base, showToken ? token : "<token>"));
      if (!showToken) console.log(`Token hidden. Read from ${credentialsPath()} or CANON_TOKEN. Only use --show-token in a private terminal to fill in the JSON.`);
      return;
    }
    case "logout": {
      const paired = Boolean(readCredentials()[base]?.cliToken);
      updateCredentials(base, () => undefined);
      console.log(paired ? `Forgot the token for ${base}. To end access, revoke it in ${PAIRED_AGENTS}.` : `Signed out of ${base}.`);
      return;
    }
    case "whoami":
      return callTool(base, "canon_whoami", {});
    case "deals":
      return callTool(base, "canon_list_deals", { ...(flags.has("--name") ? { nameContains: flags.get("--name") } : {}), ...(flags.has("--limit") ? { limit: num(flags.get("--limit")) } : {}) });
    case "deal":
      if (!rest[0]) throw new Error("Usage: canon deal <dealId>");
      return callTool(base, "canon_get_deal", { dealId: rest[0], ...(flags.has("--known-at") ? { knownAt: num(flags.get("--known-at")) } : {}), ...(flags.has("--valid-at") ? { validAt: num(flags.get("--valid-at")) } : {}) });
    case "receipts":
      if (!rest[1]) throw new Error("Usage: canon receipts <dealId> <field>");
      return callTool(base, "canon_field_receipts", { dealId: rest[0], attribute: rest[1] });
    case "propose": {
      const path = flags.get("--in");
      if (!path) throw new Error("Usage: canon propose --in <batch.json>");
      return callTool(base, "canon_propose_facts", JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>);
    }
    case "status":
      if (!rest[0]) throw new Error("Usage: canon status <batchId>");
      return callTool(base, "canon_fact_batch_status", { batchId: rest[0] });
    case "review":
      return callTool(base, "canon_review_queue", {});
    case "audit":
      return callTool(base, "canon_hygiene_audit", flags.has("--rule") ? { rule: flags.get("--rule") } : {});
    case "plans":
      return callTool(base, "canon_patch_plans", { ...(rest[0] ? { patchPlanId: rest[0] } : {}), ...(flags.has("--status") ? { status: flags.get("--status") } : {}) });
    case "automations":
      if (!rest[0]) throw new Error("Usage: canon automations <list|get|check|propose|proposals|runs|dry_run|matches_now> [--args <json>]");
      return callTool(base, "canon_automations", { action: rest[0], args: flags.has("--args") ? parseArgs(readArgs(flags.get("--args")!)) : {} });
    case "records":
    case "integrations":
    case "tam":
    case "audiences":
    case "csv-upload": {
      if (!rest[0]) throw new Error(`Usage: canon ${command} <action> [--args <json>]`);
      const tool = { records: "canon_records", integrations: "canon_integrations", tam: "canon_tam", audiences: "canon_audiences", "csv-upload": "canon_csv_upload" }[command];
      return callTool(base, tool, { action: rest[0], args: flags.has("--args") ? parseArgs(readArgs(flags.get("--args")!)) : {} });
    }
    case "workspace":
      return workspaceCommand(base, rest[0], rest.slice(1), flags);
    case "tools": {
      const client = await connect(base, { interactive: false });
      try {
        const { tools } = await client.listTools();
        for (const t of tools) console.log(`${t.name.padEnd(26)} ${(t.description ?? "").split(". ")[0]}`);
      } finally {
        await client.close();
      }
      return;
    }
    case "call":
      if (!rest[0]) throw new Error("Usage: canon call <tool> [--args <json>]");
      return callTool(base, rest[0], flags.has("--args") ? parseArgs(readArgs(flags.get("--args")!)) : {});
    default:
      throw new Error(`Unknown command: ${command}\n\n${USAGE}`);
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}

#!/usr/bin/env node
/**
 * canon — a thin CLI over Canon's hosted MCP endpoint (<url>/mcp).
 *
 * All logic lives in the app; this only authenticates and calls tools.
 *   - `canon login` runs the MCP OAuth flow (discovery, dynamic client
 *     registration, PKCE) in the browser with a loopback redirect, then keeps
 *     and refreshes the tokens in ~/.canon/credentials.json (0600).
 *   - `canon login --device` pairs this machine instead (pairDevice): it prints
 *     a link and a code to approve in any browser, and keeps the paired CLI
 *     token in the same file. A machine with no browser and a self-hosted
 *     Canon, which has no OAuth, always pair.
 *   - Headless agents may set CANON_TOKEN to a paired CLI token.
 *
 * Exit codes are the contract scripts rely on (EXIT below).
 */
import { spawn } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { renameSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { homedir, hostname } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs as parseOptions } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { UnauthorizedError, type OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import { StreamableHTTPClientTransport, StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { OAuthClientInformationMixed, OAuthClientMetadata, OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";
import { cleanLabel } from "../convex/lib/agents/label.ts";
import { exportWorkspace, httpTransport, readArchive, tarFileSink, verifyWorkspace, type LedgerPositionReport, type SectionCheck } from "./workspaceArchive.ts";
import { httpImportTransport, ImportRefusedError, importWorkspace, printImportReport, type ImportReport } from "./workspaceImport.ts";

const DEFAULT_URL = "https://canoncrm.com";
const CALLBACK_PORT = Number(process.env.CANON_CALLBACK_PORT ?? 8976);
const VERSION = "0.1.0";
const PAIRED_AGENTS = "Settings > Agents and API > Connect your agent";

/** A write Canon refused exits `failed`, and one waiting for a person exits `held`: neither is ever a success. */
export const EXIT = { ok: 0, failed: 1, usage: 2, held: 3, auth: 4, unreachable: 5 } as const;
class CliError extends Error {
  readonly exit: number;
  constructor(message: string, exit: number) {
    super(message);
    this.exit = exit;
  }
}
const usage = (message: string) => new CliError(message, EXIT.usage);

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

/** No browser here can reach this machine's loopback address: a container, a server, or a shell over SSH. */
function noLocalBrowser(): boolean {
  return existsSync("/.dockerenv") || Boolean(process.env.SSH_CONNECTION) || (process.platform === "linux" && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY);
}

function openBrowser(url: string) {
  const target = browserUrl(url);
  if (noLocalBrowser()) return;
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

/** Whether this CLI signs in to `base` with OAuth. An own install signs assistants in itself, and pairs this CLI. */
async function offersOAuth(base: string, fetchImpl: typeof fetch = fetch): Promise<boolean> {
  try {
    const response = await fetchImpl(`${base}/.well-known/oauth-protected-resource/mcp`);
    if (response.status === 404) return false;
    const { resource, authorization_servers: servers } = await response.json() as { resource?: string; authorization_servers?: string[] };
    return !resource || servers?.[0] !== new URL(resource).origin;
  } catch {
    return true;
  }
}

type Pairing = { deviceCode: string; userCode: string; verificationUrl: string; expiresInSeconds: number; intervalSeconds: number };

/**
 * Pair this machine with `base` through its device flow (src/app/api/cli/auth): show the approval page and its code,
 * wait while a signed-in member approves it, then `check` the token and only then let it replace the sign-in stored before.
 * The token is never printed.
 */
export async function pairDevice(base: string, io: { name?: string; check?: (token: string) => Promise<void>; fetchImpl?: typeof fetch; open?: (url: string) => void; wait?: (ms: number) => Promise<void>; log?: (line: string) => void } = {}): Promise<void> {
  const { name, check, fetchImpl = fetch, open = openBrowser, wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms)), log = console.error } = io;
  const post = async <T>(path: string, body: Record<string, unknown>): Promise<T> => {
    const response = await fetchImpl(`${requestBase(base)}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })
      .catch((error: unknown) => { throw connectionError(new URL(base), error); });
    if (!response.ok) throw new CliError(`${base}${path} answered HTTP ${response.status}.`, EXIT.unreachable);
    return (await response.json()) as T;
  };
  // As the server stores it, so the approver compares the same words.
  const requesterLabel = cleanLabel(`${name ? `${name}, ` : ""}canon CLI on ${hostname()}`);
  const pairing = await post<Pairing>("/api/cli/auth/start", { requesterLabel });
  const verificationUrl = browserUrl(pairing.verificationUrl);
  const publicUrl = new URL(base);
  if (base !== process.env.CANON_INTERNAL_URL || process.env.SITE_URL) {
    verificationUrl.protocol = publicUrl.protocol;
    verificationUrl.hostname = publicUrl.hostname;
    verificationUrl.port = publicUrl.port;
  }
  log(`Sign in as a member who can manage API tokens. Choose access, approval and expiry for this agent.\n  ${verificationUrl.href}\nCompare code ${pairing.userCode} and device "${requesterLabel}" with the page. Approve only the login you started. Deny any mismatch.`);
  open(verificationUrl.href);
  for (const deadline = Date.now() + pairing.expiresInSeconds * 1000; Date.now() < deadline;) {
    await wait(pairing.intervalSeconds * 1000);
    const poll = await post<{ status: string; cliToken?: string }>("/api/cli/auth/poll", { deviceCode: pairing.deviceCode });
    if (poll.status === "approved" && poll.cliToken) {
      await check?.(poll.cliToken);
      return updateCredentials(base, () => ({ cliToken: poll.cliToken }));
    }
    if (poll.status !== "pending") throw new CliError(`The pairing was ${poll.status}. Run \`canon login\` again.`, EXIT.auth);
  }
  throw new CliError("The pairing expired before anyone approved it. Run `canon login` again.", EXIT.auth);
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
  if (code === 401 || code === 403) return new CliError(`${endpoint.origin} refused the token (HTTP ${code}). Run \`canon login\`, or pair a new CLI token for CANON_TOKEN.`, EXIT.auth);
  if (code === 404) return new CliError(`No Canon MCP endpoint at ${endpoint.href} (HTTP 404). Check --url or CANON_URL; a hosted-mode server needs MCP_REMOTE_ENABLED=true.`, EXIT.unreachable);
  if (code !== undefined) return new CliError(`${endpoint.href} answered HTTP ${code}. Retry once; if it fails again, check the server's logs.`, EXIT.unreachable);
  if (error instanceof CliError) return error;
  const cause = error instanceof Error ? (error.cause as { code?: string } | undefined)?.code ?? error.message : String(error);
  if (/ECONNREFUSED|ENOTFOUND|fetch failed|EAI_AGAIN/.test(cause)) return new CliError(`Could not reach ${endpoint.origin} (${cause}). Check --url or CANON_URL and that the server is running.`, EXIT.unreachable);
  return error instanceof Error ? error : new Error(String(error));
}

/** `token`: use this one, or null for OAuth. Left out, a command uses CANON_TOKEN, then the paired token, then OAuth. */
type Connection = { base: string; workspace?: string };

function mcpUrl(base: string, workspace?: string) {
  const endpoint = new URL(`${base}/mcp`);
  if (workspace !== undefined) endpoint.searchParams.set("workspace", workspace);
  return endpoint;
}

type ConnectOptions = { interactive: boolean; token?: string | null };

async function connect({ base, workspace }: Connection, opts: ConnectOptions): Promise<Client> {
  const endpoint = mcpUrl(requestBase(base), workspace);
  try {
    return await connectTo(endpoint, base, opts);
  } catch (error) {
    throw connectionError(endpoint, error);
  }
}

async function connectTo(endpoint: URL, base: string, opts: ConnectOptions): Promise<Client> {
  const client = new Client({ name: "canon-cli", version: VERSION });
  const headless = opts.token !== undefined ? opts.token : process.env.CANON_TOKEN || readCredentials()[base]?.cliToken;
  if (headless) {
    await client.connect(new StreamableHTTPClientTransport(endpoint, { requestInit: { headers: { Authorization: `Bearer ${headless}` } } }));
    return client;
  }
  if (!opts.interactive && !readCredentials()[base]?.tokens) {
    throw new CliError(`Not signed in to ${base}. Run \`canon login\` (or set CANON_TOKEN).`, EXIT.auth);
  }
  let callback: ReturnType<typeof awaitCallback> | null = null;
  const provider = new CliOAuthProvider(base, (url) => {
    if (!opts.interactive) throw new CliError("Not signed in. Run `canon login` first (or set CANON_TOKEN).", EXIT.auth);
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

type ToolAnswer = { isError?: boolean; content?: unknown; structuredContent?: unknown };
type Held = { pendingActionId: string; status: "pending"; mode?: string };
type ListedTool = Awaited<ReturnType<Client["listTools"]>>["tools"][number];

const answerText = (answer: ToolAnswer) => ((answer.content ?? []) as Array<{ text?: string }>).map((c) => c.text ?? "").join("\n");
/** A dangerous call Canon stored for a person to approve: nothing has run. */
export function heldCall(answer: ToolAnswer): Held | null {
  const value = answer.structuredContent as Partial<Held> | undefined;
  return !answer.isError && value?.status === "pending" && typeof value.pendingActionId === "string" ? value as Held : null;
}

/** JSON for a person at a terminal is indented; for a script or an agent reading stdout it is not. */
const asJson = (data: unknown) => JSON.stringify(data, null, process.stdout.isTTY ? 2 : undefined);
/** A tool's answer: JSON, unless the tool answers in words. */
function printed(body: string): string {
  try { return asJson(JSON.parse(body)); } catch { return body; }
}

/** What a command that calls no tool did: words for a person, or with --json the same facts as data. */
function say(flags: Map<string, string>, data: object, ...lines: string[]): void {
  console.log(flags.has("--json") ? asJson(data) : lines.join("\n"));
}

/** What a person must know beside a result: with --json it goes to stderr, so stdout stays data and nothing is lost. */
function advise(flags: Map<string, string>, ...lines: string[]): void {
  if (lines.length) (flags.has("--json") ? console.error : console.log)(lines.join("\n"));
}

/** Print an answer and set the exit code it means. Data goes to stdout, even a refusal's; words for a person go to stderr. */
function report(answer: ToolAnswer): void {
  const body = answerText(answer);
  if (answer.isError) {
    if (answer.structuredContent) console.log(printed(body));
    else console.error(body);
    process.exitCode = EXIT.failed;
    return;
  }
  console.log(printed(body));
  const held = heldCall(answer);
  if (!held) return;
  console.error(`Not run yet: ${held.mode === "agent" ? "confirm it to run it" : "this call waits for approval, and Canon runs it then. For its answer, run"}: canon approvals confirm ${held.pendingActionId}`);
  process.exitCode = EXIT.held;
}

async function callTool(connection: Connection, name: string, args: Record<string, unknown>) {
  const client = await connect(connection, { interactive: false });
  try {
    report(await client.callTool({ name, arguments: args }) as ToolAnswer);
  } finally {
    await client.close();
  }
}

/** How long to wait before asking again: a person who is there approves in the first minute, so ask each second until then. */
const pollMs = (waitedMs: number) => (waitedMs < 60_000 ? 1_000 : 5_000);
/** Run a held call once a person has approved it, waiting up to `waitSeconds` for them. */
async function confirmHeld(connection: Connection, id: string, waitSeconds: number) {
  const client = await connect(connection, { interactive: false });
  const approvals = (action: string) => client.callTool({ name: "canon_approvals", arguments: { action, args: { id } } }) as Promise<ToolAnswer>;
  try {
    for (const start = Date.now(), deadline = start + waitSeconds * 1000; ;) {
      const row = await approvals("get");
      if (row.isError) return report(row);
      const { status, mode } = (row.structuredContent ?? {}) as { status?: string; mode?: string };
      // An executed call answers its confirm with the saved result and runs nothing.
      if (status === "approved" || status === "executed" || (status === "pending" && mode === "agent")) return report(await approvals("confirm"));
      if (status !== "pending") throw new CliError(`This call was ${status}; nothing more will run.`, EXIT.failed);
      const left = deadline - Date.now();
      if (left <= 0) throw new CliError(`Still waiting for approval. Approve it at ${connection.base}/dashboard/settings/approvals, then run this again (--wait <seconds> waits).`, EXIT.held);
      await new Promise((resolve) => setTimeout(resolve, Math.min(pollMs(Date.now() - start), left)));
    }
  } finally {
    await client.close();
  }
}

/** Every hosted tool, or the one named. */
async function listTools(connection: Connection, name?: string): Promise<ListedTool[]> {
  const client = await connect(connection, { interactive: false });
  try {
    const { tools } = await client.listTools();
    if (name === undefined) return tools;
    const tool = tools.find((t) => t.name === name) ?? tools.find((t) => t.name === `canon_${name.replaceAll("-", "_")}`);
    if (!tool) throw usage(`No tool ${name}. \`canon tools\` lists them.`);
    return [tool];
  } finally {
    await client.close();
  }
}

/** A tool's description. With an action, only its introduction and the lines on that action. */
export function describeTool(tool: Pick<ListedTool, "name" | "description" | "inputSchema">, action?: string): string {
  const lines = (tool.description ?? "").split("\n");
  const listed = action ? lines.filter((line) => line.startsWith(`- ${action} `) || line.startsWith(`- ${action}:`)) : lines;
  // A small tool names its actions in a sentence instead: show all of it.
  const actions = (tool.inputSchema.properties?.action as { enum?: unknown[] } | undefined)?.enum;
  const named = listed.length === 0 && actions?.includes(action) ? lines : listed;
  if (named.length === 0) throw usage(`${tool.name} has no action ${action}. \`canon describe ${tool.name}\` lists its actions.`);
  return `${tool.name}\n\n${named.join("\n")}${action ? "" : `\n\nArguments (JSON schema):\n${asJson(tool.inputSchema)}`}`;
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

function printLedgerPositions(report: LedgerPositionReport, print: (line: string) => void) {
  const { status, entries, distinctPositions, duplicatePositions, collidingEntries } = report;
  if (status === "inconclusive") {
    print("Ledger positions: inconclusive. The ledger section is missing or could not be checked in full.");
    print("Keep the original backup and verify a fresh export if available.");
    if (!duplicatePositions) return;
    print("Counts below cover only the readable entries.");
  } else {
    print(`Ledger positions: ${status}. Entries checked: ${entries}. Distinct positions: ${distinctPositions}.`);
    if (status === "clean") {
      print("No duplicate positions found in this archive. This does not check live lists or timelines.");
      return;
    }
  }
  print(`Warning: ${duplicatePositions} duplicate position${duplicatePositions === 1 ? "" : "s"}, ${collidingEntries} colliding entries by object and source:`);
  for (const { object, source, count } of report.breakdown) print(`  ${object} (${source}): ${count}`);
  print("Lists and timelines may omit saved activities or links. These counts cannot tell you which records are missing.");
  print("Keep the archive and back up the source workspace before recovery. Do not blindly replay the import.");
  print("Importing into a new workspace assigns new deal and activity IDs. It does not repair the source in place.");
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
      const seconds = Number(((Date.now() - started) / 1000).toFixed(1)), sections = Object.keys(manifest.sections).length;
      say(flags, { workspace: manifest.workspace.name, archive: out, rows, sections, bytes: size, seconds },
        `Exported ${manifest.workspace.name}: ${rows} rows in ${sections} sections, ${size} bytes, ${seconds.toFixed(1)} s.`,
        `  ${out}`);
      advise(flags, "The archive holds your CRM data in plain form. Keep it as you would the workspace itself.");
    } catch (error) {
      rmSync(out, { force: true });
      throw error;
    }
    return;
  }
  if (sub === "verify") {
    if (!rest[0]) throw usage("Usage: canon workspace verify <archive> [--url <url>]   (with CANON_EXPORT_KEY set, also compares live counts)");
    const files = readArchive(rest[0]);
    const key = process.env.CANON_EXPORT_KEY?.trim();
    const { checks, ok, ledger } = await verifyWorkspace(files, key ? httpTransport(requestBase(base), key) : undefined);
    if (flags.has("--json")) say(flags, { ok, checks, ledger });
    else {
      printChecks(checks);
      console.log(ok ? "Archive verified." : "Archive does not match.");
    }
    printLedgerPositions(ledger, (line) => advise(flags, line));
    if (!ok) process.exitCode = 1;
    return;
  }
  if (sub === "import") {
    const archive = rest[0];
    if (!archive) throw usage("Usage: canon workspace import [--dry-run] <archive>   (with CANON_IMPORT_KEY, or paste the import key when asked)");
    const files = readArchive(archive);
    const key = await exportKey("CANON_IMPORT_KEY", "Import key");
    const json = flags.has("--json");
    const print = (report: ImportReport, refused: boolean) => json ? say(flags, { refused, ...report, dryRun: flags.has("--dry-run") }) : printImportReport(report);
    try {
      const report = await importWorkspace(httpImportTransport(requestBase(base), key), files, { dryRun: flags.has("--dry-run"), log: json ? (l) => console.error(l) : (l) => console.log(l) });
      const refused = report.dryRun && report.refusals.length + report.unmapped.length > 0;
      print(report, refused);
      if (refused) process.exitCode = 1;
    } catch (error) {
      if (error instanceof ImportRefusedError) { print(error.report, true); process.exitCode = 1; return; }
      throw error;
    }
    return;
  }
  throw usage("Usage: canon workspace export [--out <path>] | canon workspace verify <archive> | canon workspace import [--dry-run] <archive>");
}

/** The mcpServers entry clients share. */
const clientConfig = (url: string, token?: string) => ({ mcpServers: { canon: { url, ...(token ? { headers: { Authorization: `Bearer ${token}` } } : {}) } } });

/** Client setup after an OAuth login: the client signs in for itself, so the URL is all it needs. */
function oauthMcpConfig(base: string, url: string): string {
  return `Your client signs in to Canon itself, in a browser.

Claude Code
claude mcp add --scope user --transport http canon ${url}

Codex
codex mcp add canon --url ${url}

Cursor (~/.cursor/mcp.json) and other mcpServers clients
${JSON.stringify(clientConfig(url), null, 2)}

For an agent with no browser, run canon login --device --url ${base} and then this command again.`;
}

function parseArgs(text: string): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw usage(`--args is not valid JSON (${error instanceof Error ? error.message : String(error)}). Pass an object, e.g. --args '{"action":"list"}', or --args @file.json.`);
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw usage("--args must be a JSON object, e.g. --args '{\"action\":\"list\"}'.");
  return value as Record<string, unknown>;
}

function mcpConfig(url: string, token: string): string {
  return `Keep tokens out of commands, chat, logs and shared files. Use private user configuration only.

Cursor (~/.cursor/mcp.json) and other mcpServers clients
${JSON.stringify(clientConfig(url, token), null, 2)}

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

  canon login [--device|--browser] [--name <text>] [--url <url>]   sign in through a browser on this machine (OAuth)
                                       --device prints a link and a code to approve in any browser instead, and
                                       stores a token for scripts and the REST API; used by itself when this
                                       machine has no browser (--browser overrides), or
                                       Canon is self-hosted. --name says which agent this is, to the person
                                       approving and in each record's history
                                       Choose read only or read and write, approval and expiry when pairing.
                                       Renewal on use extends the 90 days up to one year. Only active admins
                                       can skip approval. Individual action rules still apply.
  canon mcp-config [--url <url>] [--show-token]   hide the token unless explicitly included in private JSON
  canon logout [--url <url>]
  canon whoami                         list workspace IDs, access, approval mode and expiry
  canon --workspace <id> whoami        use that workspace for this MCP command (OAuth defaults to home)
                                       paired tokens stay in their original workspace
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
  canon records <create|update|update_rows|archive|restore> [--args <json>]   bulk ledger edits, at most 25 records
                                       update_rows gives each record its own values and expectedVersion, e.g.
                                       canon records update_rows --args '{"object":"lead","rows":[{"id":"<stream id>","values":{"status":"working"},"expectedVersion":3}]}'
  canon integrations <list_runs|stop_sync> [--args <json>]   inspect and stop provider sync work
  canon tam <action> [--args <json>]   TAM segments, jobs and recommendation acceptance
  canon audiences <action> [--args <json>]   audiences and filtered contact CSV exports
  canon csv-upload <generate_url|claim> [--args <json>]   upload preparation; imports no records
  canon workspace export [--out <path>]   export the whole workspace to an archive (an admin's export key)
  canon workspace verify <archive>     check archive integrity and duplicate ledger positions offline
                                       set CANON_EXPORT_KEY to compare live counts too
  canon workspace import [--dry-run] <archive>   import an archive into a new, empty workspace (an admin's import key)
  canon approvals [list]               calls waiting for a person's approval
  canon approvals confirm <id> [--wait <seconds>]   run an approved call once, waiting for the approval;
                                       confirming it again prints the saved answer
  canon tools [--json]                 list every hosted tool; --json includes descriptions and schemas
  canon describe <tool> [<action>] [--json]   a tool's actions and arguments
  canon call <tool> [--args <json>]    call any hosted tool; --args @file.json reads a file, --args - reads stdin
                                       e.g. canon call canon_research --args '{"action":"start","args":{"domain":"acme.com"}}'
  canon call canon_call --args <json>   run a record's method (merge, linkAccount, setRole, findPeople, ...);
                                       canon call canon_describe_object --args '{"object":"deal"}' lists them, e.g.
                                       canon call canon_call --args '{"object":"deal","id":"<stream id>","method":"roles"}'

Exit codes: 0 done, 1 refused or failed (the reason says so when some rows had already applied), 2 wrong usage,
3 waiting for approval (nothing has run), 4 not signed in, 5 Canon could not be reached. A tool's answer is JSON on
stdout, and --json makes every other result JSON too. Help is always text.

Environment: CANON_URL (default ${DEFAULT_URL}; inside a self-hosted container, its SITE_URL);
CANON_INTERNAL_URL overrides the request address only; CANON_HOME sets the credentials directory; CANON_TOKEN to use a paired CLI
token instead of OAuth (headless agents); CANON_EXPORT_KEY for workspace export and verify; CANON_IMPORT_KEY for import.`;

/** Every option and whether it takes a value. The parser is strict, so an option is never read as another one's value. */
const OPTIONS = {
  ...Object.fromEntries(["--json", "--version", "--device", "--browser", "--dry-run", "--show-token"].map((name) => [name.slice(2), { type: "boolean" as const }])),
  ...Object.fromEntries(["--args", "--in", "--known-at", "--limit", "--name", "--out", "--rule", "--status", "--url", "--valid-at", "--wait", "--workspace"].map((name) => [name.slice(2), { type: "string" as const }])),
  help: { type: "boolean" as const, short: "h" },
};

type Takes = { words: number; options?: string[] };
/** What each command takes: its options, and how many words may follow it. A subcommand with its own row comes first. */
const COMMANDS = new Map<string, Takes>([
  ["help", { words: 1 }],
  ["version", { words: 0 }],
  ["login", { words: 0, options: ["--device", "--browser", "--name"] }],
  ["mcp-config", { words: 0, options: ["--show-token"] }],
  ["logout", { words: 0 }],
  ["whoami", { words: 0 }],
  ["deals", { words: 0, options: ["--name", "--limit"] }],
  ["deal", { words: 1, options: ["--known-at", "--valid-at"] }],
  ["receipts", { words: 2 }],
  ["propose", { words: 0, options: ["--in"] }],
  ["status", { words: 1 }],
  ["review", { words: 0 }],
  ["audit", { words: 0, options: ["--rule"] }],
  ["plans", { words: 1, options: ["--status"] }],
  ...["automations", "records", "integrations", "tam", "audiences", "csv-upload", "call"].map((name): [string, Takes] => [name, { words: 1, options: ["--args"] }]),
  ["workspace export", { words: 1, options: ["--out"] }],
  ["workspace import", { words: 2, options: ["--dry-run"] }],
  ["workspace", { words: 2 }],
  ["approvals list", { words: 1 }],
  ["approvals confirm", { words: 2, options: ["--wait"] }],
  ["approvals", { words: 2 }],
  ["tools", { words: 0 }],
  ["describe", { words: 2 }],
]);
/** A tool's answer is JSON already; --json makes every other command's result JSON too. */
const ANY_COMMAND = ["--url", "--json", "--workspace"];

/** Refuse whatever the command would ignore, option or word: `logout --dry-run` must not log out. */
function checkUsed(command: string | undefined, rest: string[], flags: Map<string, string>, twice: string[]) {
  const sub = `${command} ${rest[0]}`;
  const name = COMMANDS.has(sub) ? sub : command;
  const takes: Takes | undefined = name === undefined ? { words: 0 } : COMMANDS.get(name);
  if (!takes) throw usage(`Unknown command: ${command}\n\n${USAGE}`);
  const options = [...(takes.options ?? []), ...ANY_COMMAND];
  const ignored = [...flags.keys()].find((flag) => !options.includes(flag)) ?? rest[takes.words];
  if (ignored !== undefined) throw usage(`Nothing ran: canon${name ? ` ${name}` : ""} does not take ${ignored}. Its options are ${options.join(", ")}.`);
  if (twice[0]) throw usage(`Nothing ran: --${twice[0]} was given twice.`);
}

function parse(argv: string[]) {
  try {
    const { positionals, values, tokens } = parseOptions({ args: argv, options: OPTIONS, allowPositionals: true, strict: true, tokens: true });
    const given = tokens.flatMap((token) => token.kind === "option" ? [token.name] : []);
    const twice: string[] = given.filter((name, i) => given.indexOf(name) !== i);
    return { twice, positional: positionals, flags: new Map(Object.entries(values).map(([name, value]) => [`--${name}`, String(value)])) };
  } catch (error) {
    // Node adds advice about positionals that no canon command needs.
    throw usage(`${(error instanceof Error ? error.message : String(error)).split(". To specify a positional")[0]}\n\`canon help\` lists the options.`);
  }
}

/** `@path` reads the JSON from a file (large batches) and `-` from stdin; anything else is the JSON itself. */
function readArgs(v: string) {
  if (v === "-") return readFileSync(0, "utf8");
  return v.startsWith("@") ? readFileSync(v.slice(1), "utf8") : v;
}

function num(v: string | undefined) {
  if (v === undefined) return undefined;
  const n = Number(v);
  if (!Number.isFinite(n)) throw usage(`Expected a number, got ${v}`);
  return n;
}

/** The lines of USAGE about one command. */
function commandHelp(command: string): string {
  const lines = USAGE.split("\n");
  const own = lines.filter((line, i) => {
    let start = i;
    while (start > 0 && /^ {10,}\S/.test(lines[start]!)) start--;
    return lines[start]!.startsWith(`  canon ${command} `) || lines[start] === `  canon ${command}`;
  });
  return own.length ? own.join("\n") : USAGE;
}

export function exportSlug(slug: string): string {
  return slug.replace(/[^a-zA-Z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80) || "workspace";
}

export async function main(argv = process.argv.slice(2)) {
  const { positional: [command, ...rest], flags, twice } = parse(argv);
  const base = baseUrl(flags);
  const workspace = flags.get("--workspace");
  if (workspace !== undefined && (!workspace.trim() || twice.includes("workspace") || !/^[a-zA-Z0-9_-]+$/.test(workspace))) {
    throw usage("Supply one workspace id from canon whoami.");
  }
  if (workspace && (command === "workspace" || command === "logout")) throw usage("This command does not use an MCP workspace.");
  const connection = { base, workspace };
  // Help and the version never run the command beside them.
  if (flags.has("--help")) {
    if (command === undefined) console.log(USAGE);
    // This help asks the site, so it must not pick one of two.
    else if (command === "call" && rest[0] && twice.includes("url")) throw usage("Nothing ran: --url was given twice.");
    else if (command === "call" && rest[0]) console.log(describeTool((await listTools(connection, rest[0]))[0]!));
    else console.log(commandHelp(command));
    return;
  }
  if (flags.has("--version")) return say(flags, { version: VERSION }, VERSION);
  checkUsed(command, rest, flags, twice);
  switch (command) {
    case undefined:
    case "help":
      console.log(rest[0] ? commandHelp(rest[0]) : USAGE);
      return;
    case "version":
      return say(flags, { version: VERSION }, VERSION);
    case "login": {
      if (flags.has("--device") && flags.has("--browser")) throw usage("Choose --device or --browser, not both.");
      const oauth = !flags.has("--device") && await offersOAuth(requestBase(base));
      const paired = !oauth || (!flags.has("--browser") && noLocalBrowser());
      const name = flags.has("--name") ? cleanLabel(flags.get("--name")!) : undefined;
      if (name !== undefined && !paired) throw usage("--name names a paired agent. Add --device.");
      // Leaves a full host name in the 120 characters the approver sees. The server replaces a label with Canon's own prefix.
      if (name !== undefined && (!name || name.length > 40 || /^canon-cli:/i.test(name))) throw usage('--name takes 1 to 40 characters and cannot start with "canon-cli:".');
      if (paired && oauth) console.error("No browser on this machine, so this pairs it. A member who can manage API tokens must approve; run canon login --browser to sign in with OAuth instead.");
      // Check the sign-in just made, not another credential a command would prefer.
      const check = async (token: string | null) => (await connect(connection, { interactive: !paired, token })).close();
      if (paired) await pairDevice(base, { name, check });
      else await check(null);
      // A paired token wins over OAuth in every command, so an earlier one would hide this sign-in.
      if (!paired) {
        if (readCredentials()[base]?.cliToken) console.error(`Forgot the paired token this machine kept. It still works elsewhere until it is revoked in ${PAIRED_AGENTS}.`);
        updateCredentials(base, ({ cliToken: _replaced, ...signedIn }) => signedIn);
      }
      if (process.env.CANON_TOKEN) console.error("CANON_TOKEN is set, and every command uses it instead of this sign-in. Unset it to use this one.");
      say(flags, { url: base, signedIn: true, with: paired ? "paired token" : "OAuth" }, paired ? `Paired with ${base}.` : `Signed in to ${base}.`);
      if (paired) advise(flags, `Revoke access in ${PAIRED_AGENTS}.`, "Using the same CLI and URL, run whoami to check your account, then mcp-config for client setup.");
      return;
    }
    case "mcp-config": {
      const url = mcpUrl(base, workspace).href;
      const showToken = flags.has("--show-token");
      const token = process.env.CANON_TOKEN || readCredentials()[base]?.cliToken;
      if (!token && readCredentials()[base]?.tokens) {
        if (showToken) throw new CliError(`This machine signed in with OAuth, which has no token to show. Run canon login --device --url ${base} for one.`, EXIT.auth);
        return say(flags, clientConfig(url), oauthMcpConfig(base, url));
      }
      if (!token) throw new CliError(`Not signed in to ${base}. Run canon login --url ${base} first.`, EXIT.auth);
      const shown = showToken ? token : "<token>";
      say(flags, clientConfig(url, shown), mcpConfig(url, shown));
      return advise(flags, ...(flags.has("--json") ? ["Keep tokens out of commands, chat, logs and shared files."] : []),
        ...(showToken ? [] : [`Token hidden. Read from ${credentialsPath()} or CANON_TOKEN. Only use --show-token in a private terminal to fill in the JSON.`]));
    }
    case "logout": {
      const paired = Boolean(readCredentials()[base]?.cliToken);
      updateCredentials(base, () => undefined);
      // Commands use CANON_TOKEN before anything stored, and forgetting it is not this command's to do.
      const fromEnv = Boolean(process.env.CANON_TOKEN);
      say(flags, { url: base, signedIn: fromEnv, tokenStillWorks: paired || fromEnv }, paired ? `Forgot the token for ${base}.` : `Signed out of ${base}.`);
      if (paired) advise(flags, `To end access, revoke it in ${PAIRED_AGENTS}.`);
      if (fromEnv) console.error("CANON_TOKEN is still set, and every command uses it. Unset it to sign out here.");
      return;
    }
    case "whoami":
      return callTool(connection, "canon_whoami", {});
    case "deals":
      return callTool(connection, "canon_list_deals", { ...(flags.has("--name") ? { nameContains: flags.get("--name") } : {}), ...(flags.has("--limit") ? { limit: num(flags.get("--limit")) } : {}) });
    case "deal":
      if (!rest[0]) throw usage("Usage: canon deal <dealId>");
      return callTool(connection, "canon_get_deal", { dealId: rest[0], ...(flags.has("--known-at") ? { knownAt: num(flags.get("--known-at")) } : {}), ...(flags.has("--valid-at") ? { validAt: num(flags.get("--valid-at")) } : {}) });
    case "receipts":
      if (!rest[1]) throw usage("Usage: canon receipts <dealId> <field>");
      return callTool(connection, "canon_field_receipts", { dealId: rest[0], attribute: rest[1] });
    case "propose": {
      const path = flags.get("--in");
      if (!path) throw usage("Usage: canon propose --in <batch.json>");
      return callTool(connection, "canon_propose_facts", JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>);
    }
    case "status":
      if (!rest[0]) throw usage("Usage: canon status <batchId>");
      return callTool(connection, "canon_fact_batch_status", { batchId: rest[0] });
    case "review":
      return callTool(connection, "canon_review_queue", {});
    case "audit":
      return callTool(connection, "canon_hygiene_audit", flags.has("--rule") ? { rule: flags.get("--rule") } : {});
    case "plans":
      return callTool(connection, "canon_patch_plans", { ...(rest[0] ? { patchPlanId: rest[0] } : {}), ...(flags.has("--status") ? { status: flags.get("--status") } : {}) });
    case "automations":
      if (!rest[0]) throw usage("Usage: canon automations <list|get|check|propose|proposals|runs|dry_run|matches_now> [--args <json>]");
      return callTool(connection, "canon_automations", { action: rest[0], args: flags.has("--args") ? parseArgs(readArgs(flags.get("--args")!)) : {} });
    case "records":
    case "integrations":
    case "tam":
    case "audiences":
    case "csv-upload": {
      if (!rest[0]) throw usage(`Usage: canon ${command} <action> [--args <json>]`);
      const tool = { records: "canon_records", integrations: "canon_integrations", tam: "canon_tam", audiences: "canon_audiences", "csv-upload": "canon_csv_upload" }[command];
      return callTool(connection, tool, { action: rest[0], args: flags.has("--args") ? parseArgs(readArgs(flags.get("--args")!)) : {} });
    }
    case "workspace":
      return workspaceCommand(base, rest[0], rest.slice(1), flags);
    case "tools": {
      const tools = await listTools(connection);
      if (flags.has("--json")) console.log(asJson(tools));
      else for (const t of tools) console.log(`${t.name.padEnd(26)} ${(t.description ?? "").split(/\.\s|\n/)[0]}`);
      return;
    }
    case "describe": {
      if (!rest[0]) throw usage("Usage: canon describe <tool> [<action>] [--json]");
      const tool = (await listTools(connection, rest[0]))[0]!;
      const text = describeTool(tool, rest[1]);
      console.log(flags.has("--json") ? asJson(rest[1] ? { ...tool, description: text } : tool) : text);
      return;
    }
    case "approvals": {
      const [action = "list", id] = rest;
      if (action === "list") return callTool(connection, "canon_approvals", { action, args: {} });
      if (!id || !["get", "confirm"].includes(action)) throw usage("Usage: canon approvals [list] | canon approvals get <id> | canon approvals confirm <id> [--wait <seconds>]");
      if (action === "get") return callTool(connection, "canon_approvals", { action, args: { id } });
      const wait = num(flags.get("--wait")) ?? 0;
      if (wait < 0) throw usage("--wait takes 0 or more seconds.");
      return confirmHeld(connection, id, wait);
    }
    case "call":
      if (!rest[0]) throw usage("Usage: canon call <tool> [--args <json>]");
      return callTool(connection, rest[0], flags.has("--args") ? parseArgs(readArgs(flags.get("--args")!)) : {});
    default:
      throw usage(`Unknown command: ${command}\n\n${USAGE}`);
  }
}

// Compare real paths: run from a link, or a folder with a space in its name, this must not quietly do nothing.
if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(error instanceof CliError ? error.exit : EXIT.failed);
  });
}

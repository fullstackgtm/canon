import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import type { Readable, Writable } from "node:stream";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { HttpError } from "./errors.ts";

const binary = fileURLToPath(new URL("../node_modules/.bin/claude", import.meta.url));
const timeoutMs = 90_000;
const maxOutputBytes = 512 * 1024;
const maxActive = 4;

const requestSchema = z.strictObject({
  userId: z.string().regex(/^[a-z0-9]{16,64}$/),
  token: z.string().regex(/^sk-ant-oat[0-9]{2}-[A-Za-z0-9_-]{32,512}$/),
  prompt: z.string().min(1).max(512 * 1024),
  model: z.enum(["sonnet", "haiku", "opus"]),
});

const resultSchema = z.object({
  type: z.literal("result"),
  subtype: z.literal("success"),
  is_error: z.literal(false),
  result: z.string(),
  usage: z.object({
    input_tokens: z.number(),
    output_tokens: z.number(),
    cache_creation_input_tokens: z.number().optional(),
    cache_read_input_tokens: z.number().optional(),
  }),
});

type ClaudeSpawnOptions = {
  cwd: string;
  env: Record<string, string>;
  detached: true;
  stdio: ["pipe", "pipe", "ignore"];
};
type ClaudeProcess = Pick<ChildProcess, "pid" | "on" | "once" | "kill"> & { stdin: Writable; stdout: Readable };
type ClaudeSpawn = (file: string, args: string[], options: ClaudeSpawnOptions) => ClaudeProcess;

const spawnClaude: ClaudeSpawn = (file, args, { env, ...options }) =>
  spawn(file, args, { ...options, env: env as NodeJS.ProcessEnv });

function capture(
  start: ClaudeSpawn,
  request: z.infer<typeof requestSchema>,
  home: string,
  signal: AbortSignal,
): Promise<string> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new HttpError(503, "Claude Code request cancelled"));
    const child = start(binary, [
      "-p", "--output-format", "json",
      "--tools", "", "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}',
      "--setting-sources", "", "--settings", '{"disableClaudeAiConnectors":true}',
      "--safe-mode", "--disable-slash-commands", "--no-chrome", "--no-session-persistence", "--permission-mode", "dontAsk",
      "--model", request.model,
    ], {
      cwd: home,
      env: {
        PATH: "/usr/local/bin:/usr/bin:/bin",
        HOME: home,
        CLAUDE_CODE_OAUTH_TOKEN: request.token,
        DISABLE_AUTOUPDATER: "1",
        DISABLE_TELEMETRY: "1",
      },
      detached: true,
      stdio: ["pipe", "pipe", "ignore"],
    });
    const chunks: Buffer[] = [];
    let bytes = 0;
    let failure: HttpError | undefined;
    function stop(error: HttpError) {
      if (failure) return;
      failure = error;
      if (child.pid) {
        try { process.kill(-child.pid, "SIGKILL"); } catch { child.kill("SIGKILL"); }
      } else {
        child.kill("SIGKILL");
      }
    }
    const cancel = () => stop(new HttpError(503, "Claude Code request cancelled"));
    const timer = setTimeout(() => stop(new HttpError(504, "Claude Code timed out")), timeoutMs);
    signal.addEventListener("abort", cancel, { once: true });
    child.stdout.on("data", (chunk: Buffer) => {
      if (failure) return;
      bytes += chunk.length;
      if (bytes > maxOutputBytes) return stop(new HttpError(502, "Claude Code response exceeded the size limit"));
      chunks.push(chunk);
    });
    child.on("error", () => stop(new HttpError(502, "Could not start Claude Code")));
    child.stdin.on("error", () => stop(new HttpError(502, "Claude Code could not read the request")));
    child.once("close", (code) => {
      clearTimeout(timer);
      signal.removeEventListener("abort", cancel);
      if (failure) reject(failure);
      else if (code !== 0) reject(new HttpError(502, "Claude Code could not complete the request"));
      else resolve(Buffer.concat(chunks, bytes).toString("utf8"));
    });
    child.stdin.end(request.prompt);
  });
}

export function createClaudeCodeRunner(start: ClaudeSpawn = spawnClaude) {
  const active = new Set<string>();
  return async (body: unknown, signal: AbortSignal) => {
    const parsed = requestSchema.safeParse(body);
    if (!parsed.success) throw new HttpError(400, "Invalid Claude Code request");
    const request = parsed.data;
    if (active.has(request.userId) || active.size >= maxActive) throw new HttpError(429, "Claude Code is busy");
    active.add(request.userId);
    let home: string | undefined;
    try {
      home = await mkdtemp(join(tmpdir(), "canon-claude-"));
      const stdout = await capture(start, request, home, signal);
      const { result, usage } = resultSchema.parse(JSON.parse(stdout));
      if (result.includes(request.token)) throw new HttpError(502, "Claude Code returned sensitive output");
      return { text: result, usage };
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw new HttpError(502, "Claude Code could not complete the request");
    } finally {
      try {
        if (home) await rm(home, { recursive: true, force: true });
      } finally {
        active.delete(request.userId);
      }
    }
  };
}

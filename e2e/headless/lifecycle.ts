import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmdirSync } from "node:fs";
import { join } from "node:path";

export class HeadlessError extends Error {}

export type Session = {
  directory: string;
  signal: AbortSignal;
  unverified: boolean;
};

export async function runExclusive(state: string, work: (session: Session) => Promise<number>): Promise<number> {
  const lock = join(state, "headless.lock");
  const controller = new AbortController();
  const interrupt = () => controller.abort(130);
  const terminate = () => controller.abort(143);
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", terminate);
  let status = 1;
  try {
    mkdirSync(lock, { mode: 0o700 });
    const directory = mkdtempSync(join(lock, "owner-"));
    const session = { directory, signal: controller.signal, unverified: false };
    try {
      status = await work(session);
    } catch (error) {
      if (error instanceof HeadlessError) console.error(error.message);
      else if (!session.signal.aborted) console.error("Headless run failed.");
    }
    if (session.unverified) {
      console.error("Local settings could not be verified. Check the stack before clearing .devstack/headless.lock.");
      status = 1;
    } else {
      rmdirSync(directory);
      rmdirSync(lock);
    }
  } catch {
    console.error("Cannot acquire or release .devstack/headless.lock. Check for an active or incomplete run.");
    status = 1;
  } finally {
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", terminate);
  }
  return controller.signal.aborted ? controller.signal.reason : status;
}

export type CommandResult = { status: number | null; stdout: string; stderr: string };

export function startChild(command: string, args: string[], options: {
  cwd: string;
  env: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  timeout?: number;
  maxBytes?: number;
  silent?: boolean;
}) {
  const { cwd, env, signal, timeout, silent, maxBytes = 1024 * 1024 } = options;
  signal?.throwIfAborted();
  const child = spawn(command, args, { cwd, env, detached: true, stdio: silent ? "ignore" : ["ignore", "pipe", "pipe"] });
  let closed = false;
  let failed = false;
  function kill(groupSignal: NodeJS.Signals) {
    if (closed || !child.pid) return;
    try {
      // node --test spawns one worker per file in the detached process group.
      process.kill(-child.pid, groupSignal);
    } catch {
      child.kill(groupSignal);
    }
  }
  function cancel() {
    failed = true;
    kill("SIGKILL");
  }
  function capture(stream: NodeJS.ReadableStream | null) {
    const chunks: Buffer[] = [];
    let bytes = 0;
    stream?.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > maxBytes) cancel();
      else chunks.push(chunk);
    });
    stream?.on("error", cancel);
    return () => Buffer.concat(chunks).toString("utf8");
  }
  const stdout = capture(child.stdout);
  const stderr = capture(child.stderr);
  const timer = timeout ? setTimeout(cancel, timeout) : undefined;
  signal?.addEventListener("abort", cancel, { once: true });
  const done = new Promise<CommandResult>((resolve) => {
    child.once("error", () => { failed = true; });
    child.once("close", (code) => {
      closed = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", cancel);
      resolve({ status: failed ? null : code, stdout: stdout(), stderr: stderr() });
    });
  });
  return {
    done,
    get exited() { return closed || failed || child.exitCode !== null || child.signalCode !== null; },
    async stop() {
      kill("SIGTERM");
      const force = setTimeout(cancel, 2_000);
      await done;
      clearTimeout(force);
    },
  };
}

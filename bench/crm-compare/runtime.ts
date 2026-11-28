import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import { createServer } from "node:net";
import { createReadStream, createWriteStream } from "node:fs";
import { once } from "node:events";
import { createInterface } from "node:readline";
export const root = new URL("../../", import.meta.url).pathname;
export const here = new URL("./", import.meta.url).pathname;
export async function port() {
  const s = createServer();
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  const p = (s.address() as { port: number }).port;
  await new Promise<void>((r) => s.close(() => r()));
  return p;
}
export async function* rows(path: string): AsyncGenerator<Record<string, any>> {
  for await (const line of createInterface({
    input: createReadStream(path),
    crlfDelay: Infinity,
  }))
    if (line) yield JSON.parse(line);
}
export async function batches(
  path: string,
  fn: (r: Record<string, any>[], b: number) => Promise<void>,
) {
  let batch: Record<string, any>[] = [],
    b = 0;
  for await (const row of rows(path)) {
    batch.push(row);
    if (batch.length === 2500) {
      await fn(batch, b++);
      batch = [];
    }
  }
  if (batch.length) await fn(batch, b);
}
export function launch(
  cmd: string,
  args: string[],
  dir: string,
  log: string,
  env: Record<string, string | undefined> = {},
) {
  const out = createWriteStream(log);
  const child = spawn(cmd, args, {
    cwd: dir,
    env: {
      NODE_ENV: "production",
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      TMPDIR: process.env.TMPDIR,
      ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout!.pipe(out, { end: false });
  child.stderr!.pipe(out, { end: false });
  child.once("exit", () => out.end());
  return child;
}
export async function stop(child: ChildProcess) {
  if (child.exitCode !== null) return;
  child.kill("SIGTERM");
  await once(child, "exit");
}
export async function ready(url: string, child: ChildProcess) {
  for (let i = 0; i < 600; i++) {
    if (child.exitCode !== null)
      throw Error(`process exited ${child.exitCode} before ${url}`);
    try {
      if ((await fetch(url)).ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  throw Error(`timeout ${url}`);
}
export const command = (cmd: string, args: string[]) =>
  execFileSync(cmd, args, { encoding: "utf8" }).trim();
export type Sample = {
  clientMs: number;
  serverMs: number | null;
  answer: unknown;
};
export type System = {
  name: string;
  resetWrites?: () => Promise<void>;
  query: (q: string) => Promise<Sample>;
  bulk: (records: Record<string, any>[], key: string) => Promise<Sample>;
  edit: (id: string, value: string, key: string) => Promise<Sample>;
  checkWrite: (domain: string, owner: string) => Promise<void>;
  count: () => Promise<number>;
  close: () => Promise<void>;
  version: string;
  unsupported: Record<string, string>;
};
export async function http(
  url: string,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<Sample> {
  const t = performance.now();
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  const answer = await res.json();
  const clientMs = performance.now() - t;
  if (!res.ok)
    throw Error(
      `${url}: ${res.status} ${JSON.stringify(answer).slice(0, 1000)}`,
    );
  return {
    answer,
    clientMs,
    serverMs: res.headers.has("server-timing")
      ? Number(/dur=([\d.]+)/.exec(res.headers.get("server-timing")!)?.[1])
      : null,
  };
}

import { readFile, readdir, realpath } from "node:fs/promises";
import { resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { publicIdentifier } from "../convex/lib/linkedin/warmPaths.ts";

type Profile = { id?: string; publicIdentifier?: string; name?: string; title?: string; headline?: string; exp: unknown[] };
const [directory, relationsFile, orgId, userId, memberIdentifier] = process.argv.slice(2);
if (!directory || !relationsFile || !orgId || !userId || !memberIdentifier) throw new Error("Usage: node --experimental-strip-types scripts/linkedin-network-import.ts <directory> <relations.json> <orgId> <userId> <memberIdentifier>");
const envFile = await readFile(".devstack/ports.env", "utf8");
const sandbox = envFile.match(/^DEVSTACK_SANDBOX_HOME=(.+)$/m)?.[1];
const port = envFile.match(/^CONVEX_PORT=(\d+)$/m)?.[1];
if (!sandbox || !port) throw new Error("Start this worktree's local stack first");
const settings = await readFile(".env.local", "utf8");
if (!settings.includes(`http://127.0.0.1:${port}`) && !settings.includes(`http://localhost:${port}`)) throw new Error("Refusing non-local Convex configuration");
await realpath(sandbox);
const profiles = new Map<string, { publicIdentifier: string; name?: string; headline?: string; source: "blitz" | "fetchin"; exp: unknown[] }>();
for (const [dir, source] of [["h", "fetchin"], ["hb", "blitz"]] as const) {
  for (const file of await readdir(resolve(directory, dir))) {
    if (!file.endsWith(".json")) continue;
    const p = JSON.parse(await readFile(resolve(directory, dir, file), "utf8")) as Profile;
    const id = publicIdentifier(file.slice(0, -5));
    if (!id || !Array.isArray(p.exp)) throw new Error("Invalid profile file");
    const prior = profiles.get(id);
    if (prior && prior.exp.length >= p.exp.length) {
      if (!prior.name && p.name) prior.name = p.name;
      if (!prior.headline && (p.headline || p.title)) prior.headline = p.headline ?? p.title;
      continue;
    }
    const name = p.name ?? prior?.name, headline = p.headline ?? p.title ?? prior?.headline;
    profiles.set(id, { publicIdentifier: id, ...(name ? { name } : {}), ...(headline ? { headline } : {}), source,
      exp: p.exp.map(value => {
        const j = value as Record<string, unknown>;
        return { cid: j.cid == null ? null : String(j.cid), ...(j.url ? { url: j.url } : {}), co: j.co ?? null, t: j.t ?? null, s: j.s ?? null, e: j.e ?? null };
      }) });
  }
}
const relations = JSON.parse(await readFile(relationsFile, "utf8")) as { public_identifier: string }[];
const edges = [...new Set(relations.map(r => publicIdentifier(r.public_identifier)).filter((s): s is string => Boolean(s)))];
const all = [...profiles.values()], reportedAt = Date.now();
for (let i = 0; i < Math.max(all.length, edges.length); i += 50) {
  const args = { orgId, userId, memberIdentifier, profiles: all.slice(i, i + 50), edges: edges.slice(i, i + 50), reportedAt };
  const result = spawnSync("env", ["-u", "CONVEX_DEPLOYMENT", `HOME=${sandbox}`, "CONVEX_AGENT_MODE=anonymous", "./node_modules/.bin/convex", "run", "linkedinNetwork:importBatch", JSON.stringify(args)], { encoding: "utf8" });
  if (result.status !== 0) throw new Error(`Local import failed at batch ${i / 50}: ${result.stderr}`);
  console.log(`Imported batch ${i / 50 + 1}`);
}
console.log(`Imported ${profiles.size} profiles and ${edges.length} connections into the local stack.`);

import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Whether a self-hosted install runs the newest signed release (docs/what-canon-runs.md, "Installation and updates").
 * It reads the public repository's list of release tags and the newer tags themselves, sending nothing about the
 * install. What it returns comes only from text signed with the release key this version shipped with.
 */

const REPO = "fullstackgtm/canon";
const SIGNERS = "/app/scripts/selfhost/release-signers";
const DAY = 24 * 60 * 60 * 1000;
const HOUR = 60 * 60 * 1000;

export type Release = { date: string; notes: string };
export type InstalledRelease = {
  /** The commit this install runs, and its release's date when it is one. */
  commit: string | null;
  release: string | null;
  /** Signed releases newer than it, newest first. Null when that isn't known: offline, switched off, or not a release. */
  newer: Release[] | null;
  checks: boolean;
};

/** The release dates in git's list of a repository's refs, with each tag's own id and the commit it names. */
export function releaseTags(refs: string): { date: string; tag: string; commit: string }[] {
  const found = new Map<string, { tag?: string; commit?: string }>();
  for (const [, id, date, peeled] of refs.matchAll(/([0-9a-f]{40}) refs\/tags\/release\/(\d{4}-\d{2}-\d{2})(\^\{\})?(?=[\n\0]|$)/g)) {
    found.set(date, { ...found.get(date), [peeled ? "commit" : "tag"]: id });
  }
  return [...found].flatMap(([date, { tag, commit }]) => (tag && commit ? [{ date, tag, commit }] : [])).sort((a, b) => (a.date < b.date ? 1 : -1));
}

/** The notes of a tag, if its signature is the release key's and it was signed under this date for this commit. */
export async function verifiedNotes({ date, commit }: { date: string; commit: string }, tag: { payload?: unknown; signature?: unknown }, signers: string): Promise<string | null> {
  const { payload, signature } = tag;
  if (typeof payload !== "string" || typeof signature !== "string") return null;
  const end = payload.indexOf("\n\n");
  const signedFor = payload.slice(0, Math.max(end, 0)).split("\n");
  if (!signedFor.includes(`tag release/${date}`) || !signedFor.includes(`object ${commit}`)) return null;
  const principal = (await readFile(signers, "utf8")).split("\n").find((line) => line.trim() && !line.startsWith("#"))?.split(" ")[0];
  if (!principal) return null;
  const dir = await mkdtemp(join(tmpdir(), "canon-release-"));
  try {
    await writeFile(join(dir, "signature"), signature);
    const good = await new Promise<boolean>((done) => {
      const child = spawn("ssh-keygen", ["-Y", "verify", "-f", signers, "-I", principal, "-n", "git", "-s", join(dir, "signature")], { stdio: ["pipe", "ignore", "ignore"], timeout: 10_000 });
      child.once("error", () => done(false));
      child.once("close", (code) => done(code === 0));
      child.stdin.on("error", () => {});
      child.stdin.end(payload);
    });
    return good ? payload.slice(end + 2).trim() : null;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function get(url: string): Promise<Response> {
  const response = await fetch(url, { headers: { "user-agent": "canon" }, signal: AbortSignal.timeout(8000), cache: "no-store" });
  if (!response.ok) throw new Error(`${response.status} from ${new URL(url).host}`);
  return response;
}

// Asks for the same tags whichever version runs, so the requests don't tell it.
async function look(commit: string): Promise<Pick<InstalledRelease, "release" | "newer">> {
  const tomorrow = new Date(Date.now() + DAY).toISOString().slice(0, 10);
  const tags = releaseTags(await (await get(`https://github.com/${REPO}.git/info/refs?service=git-upload-pack`)).text()).filter(({ date }) => date <= tomorrow);
  const recent = await Promise.all(tags.slice(0, 10).map(async (tag) => {
    const { verification } = await (await get(`https://api.github.com/repos/${REPO}/git/tags/${tag.tag}`)).json() as { verification?: { payload?: unknown; signature?: unknown } };
    return { ...tag, notes: await verifiedNotes(tag, verification ?? {}, SIGNERS) };
  }));
  const signed = recent.find((tag) => tag.commit === commit && tag.notes !== null);
  // One older than those is only listed, not checked, so its date places it and isn't shown.
  const mine = signed ?? tags.findLast((tag) => tag.commit === commit);
  if (!mine) return { release: null, newer: null };
  const later = recent.filter(({ date }) => date > mine.date);
  const newer = later.flatMap(({ date, notes }) => (notes === null ? [] : [{ date, notes }]));
  // Without a signed tag for this version, or with a later one that isn't signed, "nothing newer" is not known.
  return { release: signed?.date ?? null, newer: newer.length || (signed && !later.length) ? newer : null };
}

let last: { until: number; result: ReturnType<typeof look> } | null = null;

export async function installedRelease(env: Record<string, string | undefined> = process.env): Promise<InstalledRelease> {
  const commit = env.RELEASE_GIT_SHA || null;
  const checks = env.CANON_UPDATE_CHECK?.trim().toLowerCase() !== "off";
  const unknown = { commit, release: null, newer: null, checks };
  if (!commit || !checks) return unknown;
  // Once a day at most, and only when an admin looks. After a failure, such as no internet, once an hour.
  if (!last || last.until < Date.now()) last = { until: Date.now() + DAY, result: look(commit) };
  const current = last;
  try {
    return { ...unknown, ...await current.result };
  } catch {
    current.until = Math.min(current.until, Date.now() + HOUR);
    return unknown;
  }
}

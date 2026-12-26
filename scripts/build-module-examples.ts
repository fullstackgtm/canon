/**
 * Builds the modules Canon ships (docs/modules.md, "Modules Canon ships"). Each `modules/examples/<slug>/` holds a
 * module.json and its server.ts; this writes each one's server bundle (dist/module.js) and
 * modules/examples/_examples.generated.ts, the files Convex installs from with no GitHub (`canon:<slug>`), each with
 * the hash an install pins. It also writes _cards.generated.ts, the few manifest fields the nav reads on every page.
 * Any problem in a module fails the build.
 *
 *   node --experimental-strip-types scripts/build-module-examples.ts
 *
 * tests/modules.test.ts fails when a bundle or a generated file is stale.
 */
import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { MODULE_FILE, parseModuleManifest, type ModuleManifest } from "../modules/kernel/manifest.ts";
import { bundleHash } from "../modules/kernel/bundleHash.ts";
import { buildModule } from "../modules/kernel/tools/build.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
export const EXAMPLES_DIR = join(ROOT, "modules", "examples");
export const EXAMPLES_FILE = join(EXAMPLES_DIR, "_examples.generated.ts");
export const CARDS_FILE = join(EXAMPLES_DIR, "_cards.generated.ts");

/** Each example's directory, by slug (the name of its id, which is its address). */
function exampleDirs(): Array<{ slug: string; dir: string }> {
  return readdirSync(EXAMPLES_DIR).sort().flatMap((name) => {
    const dir = join(EXAMPLES_DIR, name);
    if (!statSync(dir).isDirectory()) return [];
    const parsed = parseModuleManifest(JSON.parse(readFileSync(join(dir, MODULE_FILE), "utf8")));
    if (!parsed.ok) throw new Error(`${relative(ROOT, join(dir, MODULE_FILE))}:\n  ${parsed.errors.join("\n  ")}`);
    const slug = parsed.manifest.id.slice(parsed.manifest.id.indexOf("/") + 1);
    if (slug !== name) throw new Error(`${relative(ROOT, dir)} holds ${parsed.manifest.id}: name the directory ${slug}`);
    return [{ slug, dir }];
  });
}

const STAGES = ["plan", "prospect", "deals", "close", "customers", "across"];
/**
 * What browse.json, beside module.json, says of an example: where Customization Browse groups it, and what each version
 * brought in plain words, for the notice an admin with an older one gets. Kept out of the manifest and its hash, so
 * changing either never offers installed workspaces an update.
 */
function browseOf(dir: string, version: string): { stage: string; news: Record<string, string> } {
  const file = relative(ROOT, join(dir, "browse.json"));
  const { stage, news = {} } = JSON.parse(readFileSync(join(dir, "browse.json"), "utf8")) as { stage?: unknown; news?: Record<string, unknown> };
  if (typeof stage !== "string" || !STAGES.includes(stage)) throw new Error(`${file}: stage must be one of ${STAGES.join(", ")}`);
  for (const [v, text] of Object.entries(news)) if (!/^\d+\.\d+\.\d+$/.test(v) || typeof text !== "string" || !text.trim()) throw new Error(`${file}: news holds one sentence or two per version`);
  // Once a module says what its versions bring, a new one without a line would reach admins unexplained.
  if (Object.keys(news).length && !news[version]) throw new Error(`${file}: say in news what ${version} brings, for someone who already uses the module`);
  return { stage, news: news as Record<string, string> };
}

const CARD_FIELDS = ["id", "title", "description", "version", "server", "nav", "links", "default"] as const;
/** What the nav shows of a module before a workspace has it, with the two fields that decide whether it does. */
export const moduleCard = (manifest: ModuleManifest) =>
  Object.fromEntries(CARD_FIELDS.flatMap((field) => (manifest[field] === undefined ? [] : [[field, manifest[field]]]))) as Pick<ModuleManifest, (typeof CARD_FIELDS)[number]>;

/** Every example built: its bundle (path and code) and the two generated files' text. */
export async function buildExamples(): Promise<{ bundles: Array<{ path: string; code: string }>; generated: string; cards: string }> {
  const bundles: Array<{ path: string; code: string }> = [];
  const entries: string[] = [];
  const cardEntries: string[] = [];
  for (const { slug, dir } of exampleDirs()) {
    const manifest = readFileSync(join(dir, MODULE_FILE), "utf8");
    const built = JSON.parse(manifest).server ? await buildModule(dir) : null;
    if (built) bundles.push({ path: built.path, code: built.code });
    const bundle = built?.code ?? null;
    const sha = await bundleHash(`${manifest}\n${bundle ?? ""}`);
    const { stage, news } = browseOf(dir, JSON.parse(manifest).version);
    cardEntries.push(`  ${JSON.stringify(slug)}: ${JSON.stringify({ ...moduleCard(JSON.parse(manifest)), ...(Object.keys(news).length ? { news } : {}) })},`);
    entries.push(`  ${JSON.stringify(slug)}: { sha: ${JSON.stringify(sha)}, manifest: ${JSON.stringify(manifest)}, bundle: ${JSON.stringify(bundle)}, stage: ${JSON.stringify(stage)} },`);
  }
  const generated = [
    "// Generated by scripts/build-module-examples.ts from modules/examples/<slug>/. Do not edit: run it again.",
    "/** The modules Canon ships, by slug: module.json as written, its server bundle, the hash an install pins, and its sales stage on Browse. */",
    "export const MODULE_EXAMPLES: Record<string, { sha: string; manifest: string; bundle: string | null; stage: string }> = {",
    ...entries,
    "};",
    "",
  ].join("\n");
  const cards = [
    "// Generated by scripts/build-module-examples.ts from modules/examples/<slug>/. Do not edit: run it again.",
    'import type { ModuleManifest } from "../kernel/manifest.ts";',
    "/** What the nav reads of each module Canon ships, by slug. Every page loads this, so it leaves out the manifests and bundles (_examples.generated.ts). */",
    `export const MODULE_CARDS: Record<string, Pick<ModuleManifest, ${CARD_FIELDS.map((field) => JSON.stringify(field)).join(" | ")}> & { news?: Record<string, string> }> = {`,
    ...cardEntries,
    "};",
    "",
  ].join("\n");
  return { bundles, generated, cards };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { bundles, generated, cards } = await buildExamples();
  for (const b of bundles) {
    mkdirSync(dirname(b.path), { recursive: true });
    writeFileSync(b.path, b.code);
    console.log(`wrote ${relative(process.cwd(), b.path)} (${b.code.length} bytes)`);
  }
  writeFileSync(EXAMPLES_FILE, generated);
  writeFileSync(CARDS_FILE, cards);
  for (const file of [EXAMPLES_FILE, CARDS_FILE]) console.log(`wrote ${relative(process.cwd(), file)}`);
}

import assert from "node:assert/strict";
import { test } from "node:test";
import { FIRST_PARTY_MARKDOWN, RECIPE_BUNDLES } from "../recipes/_bundles.generated.ts";
import { bundleHash } from "../services/recipe-runtime/src/protocol.ts";
import { readFileSync } from "node:fs";
import { merge3 } from "../recipes/merge.ts";

/** The canon-base version Canon ships, which a copy of it was made from or merges up to. */
const BASE = /^version: (\S+)$/m.exec(FIRST_PARTY_MARKDOWN["canon-base"])![1];
import { handle, type Loader } from "../services/recipe-runtime/src/index.ts";
import { loadConvex, memoryDb } from "./convexHandlers.ts";

const user = { _id: "user", orgId: "org", role: "admin", name: "Riley" };
const mods = loadConvex(["workspaceRecipes.ts", "recipes.ts", "lib/recipes.ts"], {
  "lib.ts": (r) => ({ ...r, getCurrentUser: async () => user, requireUser: async () => user, agentClientOf: async () => null }),
});

/** A workspace with an admin, and an action context that runs the modules' queries and mutations on it. */
function workspace(fn = mods) {
  const db = memoryDb({ organizations: [{ _id: "org", name: "Acme", slug: "acme" }], users: [user] });
  const stored = new Set<string>();
  let blobs = 0;
  const storage = { store: async () => { stored.add(`blob:${++blobs}`); return `blob:${blobs}`; }, delete: async (id: string) => { stored.delete(id); } };
  const scheduled: string[] = [];
  const scheduler = { runAfter: async (_ms: number, ref: unknown) => { scheduled.push(String(ref)); return null; } };
  const mods = fn;
  const fnw = mods["workspaceRecipes.ts"];
  const call = (ref: unknown, args: unknown) => fnw[String(ref).split(".").pop()!].handler({ db, storage, scheduler }, args);
  const ctx = { db, storage, scheduler, runQuery: call, runMutation: call };
  return { db, ctx, stored, scheduled, fn: fnw, recipes: mods["recipes.ts"], lib: mods["lib/recipes.ts"] as unknown as Record<string, (...args: unknown[]) => Promise<any>> };
}

const plain = (x: unknown) => JSON.parse(JSON.stringify(x));
/** A module's plain function, which loadConvex types as a handler. */
const fnOf = (mod: Record<string, unknown>, name: string) => mod[name] as (...args: unknown[]) => Promise<any>;
/** `markdown` with the section headed `title` moved above the one headed `above`, as an editor would. */
function moveAbove(markdown: string, title: string, above: string) {
  const lines = markdown.split("\n");
  const at = (t: string) => lines.findIndex((l) => new RegExp(`^#+ ${t} \\{`).test(l));
  const from = at(title), to = at(above);
  const level = /^#+/.exec(lines[from])![0].length;
  const end = lines.findIndex((l, i) => i > from && new RegExp(`^#{1,${level}} `).test(l));
  return [...lines.slice(0, to), ...lines.slice(from, end), ...lines.slice(to, from), ...lines.slice(end)].join("\n");
}

test("Customize copies a recipe's markdown with its provenance and settings, and keeps a TypeScript bundle by its hash", async () => {
  const w = workspace();
  await w.db.insert("recipeRevisions", { orgId: "org", recipeId: "fsgtm-enterprise-deal", revision: 4, settings: { quietDays: 9 }, parent: null, author: { kind: "user", id: "user" }, status: "current", createdAt: 1 });
  const { recipeId } = await w.fn.customize.handler(w.ctx, { recipeId: "fsgtm-enterprise-deal" });
  assert.equal(recipeId, "@workspace/fsgtm-enterprise-deal");

  const source = FIRST_PARTY_MARKDOWN["fsgtm-enterprise-deal"];
  const [pkg] = w.db.rows("recipePackages");
  assert.deepEqual(plain(pkg.source), {
    kind: "workspace", markdownHash: (w.db.rows("recipeMarkdownRevisions")[0].markdownHash as string), bundle: "kept",
    forkedFrom: { id: "fsgtm-enterprise-deal", version: "1.2.0", markdownHash: await bundleHash(source) },
  });
  assert.equal(pkg.bundleHash, RECIPE_BUNDLES["fsgtm-enterprise-deal"]!.hash, "the copy runs the source's exact bundle");

  const [rev] = w.db.rows("recipeMarkdownRevisions");
  const changed = (rev.markdown as string).split("\n").filter((l, i) => l !== source.split("\n")[i]);
  assert.deepEqual(changed, ['id: "@workspace/fsgtm-enterprise-deal"', `title: "Acme's Enterprise multi-touch deal"`, "author: { org: acme, kind: agency }"]);
  assert.equal(rev.status, "current");
  assert.deepEqual(plain(w.db.rows("recipeRevisions").filter((r) => r.recipeId === recipeId).map((r) => r.settings)), [{ quietDays: 9 }], "the copy starts on the source's settings");

  const again = await w.fn.customize.handler(w.ctx, { recipeId: "fsgtm-enterprise-deal" });
  assert.equal(again.recipeId, "@workspace/fsgtm-enterprise-deal-2");
});

test("a save refuses a stale base, an error at its line and inline TypeScript; a save and a revert each write a revision", async () => {
  const w = workspace();
  const { recipeId } = await w.fn.customize.handler(w.ctx, { recipeId: "canon-base" });
  const open = await w.fn.editor.handler(w.ctx, { recipeId });
  const lineOf = (md: string, text: string) => md.split("\n").findIndex((l) => l.includes(text)) + 1;

  const moved = moveAbove(open.markdown, "Timeline", "Overview");
  await assert.rejects(w.fn.save.handler(w.ctx, { recipeId, markdown: moved, baseRevision: 0 }), /since you opened it/);
  const broken = moved.replace("{section=timeline", "{section=timelime");
  await assert.rejects(w.fn.save.handler(w.ctx, { recipeId, markdown: broken, baseRevision: 1 }), new RegExp(`line ${lineOf(broken, "section=timelime")}:`));
  const coded = `${moved}\n\`\`\`ts\ncanon.check("x", () => []);\n\`\`\`\n`;
  await assert.rejects(w.fn.save.handler(w.ctx, { recipeId, markdown: coded, baseRevision: 1 }), new RegExp(`line ${lineOf(coded, "```ts")}:`));
  assert.equal(w.db.rows("recipeMarkdownRevisions").length, 1, "nothing written");

  const saved = await w.fn.save.handler(w.ctx, { recipeId, markdown: moved, note: "Timeline first", baseRevision: 1 });
  assert.deepEqual(plain(saved), { revision: 2, changed: true, ignoredSettings: [], evals: [], evalsNotRun: null, blocked: false });
  const dealPage = async () => (await w.lib.recipeIn(w.ctx, "org", recipeId)).recipe.dealPage.map((s: { component: string }) => s.component);
  assert.deepEqual(plain((await dealPage()).slice(0, 3)), ["header", "timeline", "fields"]);

  const reverted = await w.fn.revert.handler(w.ctx, { recipeId, revision: 1 });
  assert.equal(reverted.revision, 3);
  const revs = await w.fn.revisions.handler(w.ctx, { recipeId });
  assert.deepEqual(plain(revs.revisions.map((r: { revision: number; status: string; note: string }) => [r.revision, r.status, r.note])), [
    [3, "current", "Reverted to revision 1"], [2, "superseded", "Timeline first"], [1, "superseded", `Customized from Canon defaults v${BASE}`],
  ]);
  assert.equal((await w.fn.markdown.handler(w.ctx, { recipeId })).markdown, open.markdown);
  assert.deepEqual(plain((await dealPage()).slice(0, 3)), ["header", "fields", "fields"]);
  assert.deepEqual([...w.stored], ["blob:3"], "each save's builtins bundle replaced the one before");
});

test("a workspace recipe enabled at the deal page is what enabledFor and orgRecipe run", async () => {
  const w = workspace();
  const { recipeId } = await w.fn.customize.handler(w.ctx, { recipeId: "fsgtm-enterprise-deal" });
  const open = await w.fn.editor.handler(w.ctx, { recipeId });
  await w.fn.save.handler(w.ctx, { recipeId, markdown: moveAbove(open.markdown, "Activity", "Next action"), baseRevision: 1 });
  assert.equal((await w.lib.orgRecipe(w.ctx, "org")).recipe.id, "fsgtm-enterprise-deal", "off until someone picks it");

  await w.recipes.enableContribution.handler(w.ctx, { point: "deal.page", recipeId, key: "page" });
  const [on] = await w.lib.enabledFor(w.ctx, "org", "deal.page");
  assert.equal(on.recipe.id, recipeId);
  const run = await w.lib.orgRecipe(w.ctx, "org");
  const titles = run.recipe.dealPage.map((s: { title: string }) => s.title);
  assert.ok(titles.indexOf("Activity") < titles.indexOf("Next action"));
  assert.deepEqual(plain(run.ref.bundle), { hash: RECIPE_BUNDLES["fsgtm-enterprise-deal"]!.hash, storageId: "blob:1" });
  assert.equal(run.plays?.quietDays, 14);

  // A copy of a version that places its header, products, splits and apps can take them all out; only a copy of an
  // older version, which never named them, has them drawn where they were.
  const frame = await w.recipes.forOrg.handler(w.ctx, {});
  assert.equal(frame.dealPage.oldFrame, false);
  const current = (await w.fn.editor.handler(w.ctx, { recipeId })).markdown as string;
  const bare = current.replace(/### Deal \{section=header\}[\s\S]*?(?=### Queue)/, "").replace(/### Products \{section=products\}[\s\S]*?(?=## Writing a touch)/, "");
  await w.fn.save.handler(w.ctx, { recipeId, markdown: bare, baseRevision: 2 });
  const after = await w.recipes.forOrg.handler(w.ctx, {});
  assert.deepEqual([after.dealPage.oldFrame, after.dealPage.sections.some((s: { component: string }) => ["header", "products", "splits", "apps"].includes(s.component))], [false, false]);
  (w.db.rows("recipePackages")[0].source as { forkedFrom: { version: string } }).forkedFrom.version = "1.1.0";
  assert.equal((await w.recipes.forOrg.handler(w.ctx, {})).dealPage.oldFrame, true);
});

test("merge3 applies a change only one side made, marks a clash, and keeps text both made alike; a merged save records its upstream", async () => {
  const base = "a\nb\nc\nd\ne\nf";
  assert.deepEqual(merge3(base, "a\nB\nc\nd\ne\nf", "a\nb\nc\nd\nE\nf\ng"), { text: "a\nB\nc\nd\nE\nf\ng", conflicts: 0, applied: 2 });
  assert.deepEqual(merge3(base, "a\nb\nC1\nd\ne\nf", "a\nb\nC2\nd\ne\nf", "upstream v2"), { text: "a\nb\n<<<<<<< yours\nC1\n=======\nC2\n>>>>>>> upstream v2\nd\ne\nf", conflicts: 1, applied: 0 });
  assert.deepEqual(merge3(base, "a\nX\nc\nd\ne\nf", "a\nX\nc\nd\ne\nf"), { text: "a\nX\nc\nd\ne\nf", conflicts: 0, applied: 1 });

  // A copy of Canon defaults 1.1.0, before it gained the ICP fit model; Canon now ships a later one.
  const w = workspace();
  const now = FIRST_PARTY_MARKDOWN["canon-base"].split("\n");
  const fit = now.findIndex((l) => l.startsWith("# ICP fit")), next = now.findIndex((l, i) => i > fit && l.startsWith("# "));
  const older = [...now.slice(0, fit), ...now.slice(next)].join("\n").replace(`version: ${BASE}`, "version: 1.1.0").replace(" scoring.fit,", "").replace("lead scoring, ICP fit,", "lead scoring,");
  const { recipeId } = await fnOf(w.fn, "copyOf")(w.ctx, { recipeId: "canon-base" }, older);
  assert.deepEqual(plain((await w.fn.editor.handler(w.ctx, { recipeId })).upstream), { id: "canon-base", title: "Canon defaults", version: BASE, from: "1.1.0" });
  const ours = (await w.fn.editor.handler(w.ctx, { recipeId })).markdown.replace(/^description: .*$/m, 'description: "Ours."');
  const u = await w.fn.upstream.handler(w.ctx, { recipeId });
  const merged = merge3(u.base, ours, u.theirs, `upstream v${BASE}`);
  assert.equal(merged.conflicts, 1, "both changed the description");
  const resolved = merged.text.replace(/<<<<<<< yours\n(.*)\n=======\n.*\n>>>>>>> upstream v[\d.]+/, "$1");
  assert.ok(resolved.includes("# ICP fit {model=scoring.fit}") && resolved.includes('description: "Ours."'));
  const out = await w.fn.save.handler(w.ctx, { recipeId, markdown: resolved, baseRevision: 1, upstreamVersion: BASE });
  assert.equal(out.revision, 2);
  const [pkg] = w.db.rows("recipePackages");
  assert.deepEqual(plain((pkg.source as { forkedFrom: unknown }).forkedFrom), { id: "canon-base", version: BASE, markdownHash: await bundleHash(FIRST_PARTY_MARKDOWN["canon-base"]) });
  const rev = w.db.rows("recipeMarkdownRevisions").find((r) => r.revision === 2)!;
  assert.deepEqual([rev.note, (rev.upstream as { version: string }).version, (rev.upstream as { markdown: string }).markdown === u.theirs], [`Merged upstream v${BASE}`, BASE, true]);
  assert.equal((await w.fn.editor.handler(w.ctx, { recipeId })).upstream, null);
});

test("a save runs the draft's evals in the runtime, and failing ones stop it until the admin saves anyway", async (t) => {
  const importCode = (code: string) => import(`data:text/javascript;base64,${Buffer.from(code).toString("base64")}`) as Promise<{ run: (s: unknown, c: unknown) => unknown }>;
  const loader: Loader = { get: (_id, code) => ({ getEntrypoint: () => ({ run: async (s, c) => (await importCode((await code()).modules["recipe.js"])).run(s, c) as unknown[] }) }) };
  const runtime = ((url: string, init?: RequestInit) => handle(new Request(url, init), { LOADER: loader, RECIPE_RUNTIME_SECRET: "test-secret-0123456789" })) as typeof fetch;
  Object.assign(process.env, { RECIPE_RUNTIME_URL: "https://runtime.test", RECIPE_RUNTIME_SECRET: "test-secret-0123456789" });
  t.after(() => { delete process.env.RECIPE_RUNTIME_URL; delete process.env.RECIPE_RUNTIME_SECRET; });
  const w = workspace(loadConvex(["workspaceRecipes.ts", "recipes.ts", "lib/recipes.ts"], { "lib.ts": (r) => ({ ...r, getCurrentUser: async () => user, requireUser: async () => user, agentClientOf: async () => null }) }, { fetch: runtime }));
  const velocity = readFileSync("recipes/fsgtm-velocity-deal/recipe.md", "utf8");
  const pkg = await fnOf(w.recipes, "checkPackage")(velocity, null);
  await w.db.insert("recipePackages", {
    orgId: "org", recipeId: "@fsgtm/velocity-deal", version: "3.0.0", manifest: pkg.manifestText, bundleHash: pkg.hash, bundleStorageId: "blob:0",
    source: { kind: "github-public", owner: "fsgtm", repo: "recipes", ref: "v3.0.0", sha: "a".repeat(40) }, installedBy: "user", installedAt: 1, status: "installed",
  });
  const { recipeId } = await fnOf(w.fn, "copyOf")(w.ctx, { recipeId: "@fsgtm/velocity-deal" }, velocity);
  const base = (await w.fn.editor.handler(w.ctx, { recipeId })).markdown;
  const looser = base.replace("| emailMaxWords | int | 60 |", "| emailMaxWords | int | 80 |");

  const blocked = await w.fn.save.handler(w.ctx, { recipeId, markdown: looser, baseRevision: 1 });
  assert.deepEqual(plain({ blocked: blocked.blocked, changed: blocked.changed, failing: blocked.evals.filter((e: { ok: boolean }) => !e.ok).map((e: { name: string }) => e.name), of: blocked.evals.length }),
    { blocked: true, changed: false, failing: ["70 words is too long"], of: 6 });
  assert.equal(w.db.rows("recipeMarkdownRevisions").length, 1, "nothing saved");

  await w.recipes.enableContribution.handler(w.ctx, { point: "deal.page", recipeId, key: "page" });
  await w.fn.savePersonal.handler(w.ctx, { object: "deal", recipeId, markdown: looser, baseMarkdown: base, layerRevision: 0 });
  const promotion = { layerId: w.db.rows("pageLayers")[0]._id, target: { kind: "role", roleKey: "rep" } };
  assert.equal((await w.fn.promote.handler(w.ctx, promotion)).blocked, true);
  assert.equal(w.db.rows("rolePageLayers").length, 0);
  assert.equal(w.db.rows("pageLayers").length, 1);

  const anyway = await w.fn.save.handler(w.ctx, { recipeId, markdown: looser, baseRevision: 1, acceptFailingEvals: true });
  assert.deepEqual([anyway.blocked, anyway.revision], [false, 2]);
});

test("a save that takes the ICP fit model away from the copy in force rescores on the fallback's", async () => {
  const w = workspace();
  const { recipeId } = await w.fn.customize.handler(w.ctx, { recipeId: "canon-base" });
  const open = await w.fn.editor.handler(w.ctx, { recipeId });
  const richer = open.markdown.replace("| fitBase | int | 10 |", "| fitBase | int | 20 |");
  await w.fn.save.handler(w.ctx, { recipeId, markdown: richer, baseRevision: 1 });
  await w.recipes.enableContribution.handler(w.ctx, { point: "scoring.fit", recipeId, key: "model" });
  w.scheduled.length = 0;

  const lines: string[] = richer.split("\n");
  const from = lines.findIndex((l) => l.startsWith("# ICP fit")), to = lines.findIndex((l, i) => i > from && l.startsWith("# "));
  const without = [...lines.slice(0, from), ...lines.slice(to)].join("\n").replace(" scoring.fit,", "");
  await w.fn.save.handler(w.ctx, { recipeId, markdown: without, baseRevision: 2 });
  assert.equal(w.db.rows("fitReconciliations")[0].revision, 2);
  assert.equal(w.db.rows("fitReconciliations")[0].acknowledgedRevision, 0);
  assert.equal(w.scheduled.length, 0, "the outstanding fit reconciliation also picks up the fallback model");
});

test("a kept-bundle copy reverts across an upstream merge to the revision's own bundle; a legacy revision with none is refused", async () => {
  let bundles!: { FIRST_PARTY_MARKDOWN: Record<string, string>; RECIPE_BUNDLES: Record<string, { hash: string; code: string }> };
  const w = workspace(loadConvex(["workspaceRecipes.ts", "recipes.ts", "lib/recipes.ts"], {
    "lib.ts": (r) => ({ ...r, getCurrentUser: async () => user, requireUser: async () => user, agentClientOf: async () => null }),
    "../recipes/_bundles.generated.ts": (r) => (bundles = { ...r, FIRST_PARTY_MARKDOWN: { ...FIRST_PARTY_MARKDOWN }, RECIPE_BUNDLES: { ...RECIPE_BUNDLES } } as typeof bundles),
  }));
  const id = "fsgtm-enterprise-deal";
  const { recipeId } = await w.fn.customize.handler(w.ctx, { recipeId: id });
  const before = (await w.fn.editor.handler(w.ctx, { recipeId })).markdown;
  const old = { hash: RECIPE_BUNDLES[id]!.hash, storageId: "blob:1" };

  // Upstream changes a prompt, so it ships a new bundle; the copy merges it.
  bundles.FIRST_PARTY_MARKDOWN[id] = FIRST_PARTY_MARKDOWN[id].replace("Compare these ICP buyers", "Compare these two ICP buyers");
  const code = "export async function run() { return []; }";
  bundles.RECIPE_BUNDLES[id] = { hash: await bundleHash(code), code };
  const u = await w.fn.upstream.handler(w.ctx, { recipeId });
  const merged = merge3(u.base, before, u.theirs, `upstream v${u.version}`);
  await w.fn.save.handler(w.ctx, { recipeId, markdown: merged.text, baseRevision: 1, upstreamVersion: u.version });
  const pkg = () => w.db.rows("recipePackages")[0];
  assert.deepEqual([pkg().bundleHash, pkg().bundleStorageId], [bundles.RECIPE_BUNDLES[id].hash, "blob:2"]);

  // Before each revision recorded its bundle, the code revision 1 ran is unknown once a merge has replaced it.
  const rev1 = w.db.rows("recipeMarkdownRevisions").find((r) => r.revision === 1)!;
  const recorded = rev1.bundle;
  delete rev1.bundle;
  await assert.rejects(w.fn.revert.handler(w.ctx, { recipeId, revision: 1 }), /doesn't record the TypeScript bundle it ran on.*upstream v1\.2\.0/);
  rev1.bundle = recorded;

  const reverted = await w.fn.revert.handler(w.ctx, { recipeId, revision: 1 });
  assert.equal(reverted.revision, 3);
  assert.deepEqual([pkg().bundleHash, pkg().bundleStorageId], [old.hash, old.storageId], "the package runs revision 1's bundle again");
  assert.equal((await w.fn.markdown.handler(w.ctx, { recipeId })).markdown, before);
  await w.recipes.enableContribution.handler(w.ctx, { point: "deal.page", recipeId, key: "page" });
  assert.deepEqual(plain((await w.lib.orgRecipe(w.ctx, "org")).ref.bundle), old, "runPlays and evals load the old bundle");
  assert.deepEqual([...w.stored].sort(), ["blob:1", "blob:2"], "no bundle a revision records is deleted");
});

test("personal page layers isolate viewers and tenants, allow members and enforce revision and count limits", async () => {
  const w = workspace();
  const base = FIRST_PARTY_MARKDOWN["canon-base"];
  const { apply } = await import("../recipes/md/edit.ts");
  const edit = apply(base, { op: "setCollapsed", object: "account", section: { component: "history" }, collapsed: true });
  assert.ok("markdown" in edit);
  const copy = await w.fn.customize.handler(w.ctx, { recipeId: "canon-base" });
  user.role = "member";
  try {
    await assert.rejects(w.fn.save.handler(w.ctx, { recipeId: copy.recipeId, markdown: base, baseRevision: 1 }));
    await w.fn.savePersonal.handler(w.ctx, { object: "account", recipeId: "canon-base", markdown: edit.markdown, baseMarkdown: base, layerRevision: 0 });
    const owner = await w.recipes.recordPage.handler(w.ctx, { object: "account" });
    assert.equal(owner.sections.find((s: { component: string }) => s.component === "history").collapsed, true);
    await assert.rejects(w.fn.savePersonal.handler(w.ctx, { object: "account", recipeId: "canon-base", markdown: base, baseMarkdown: base, layerRevision: 0 }));
    const added = apply(edit.markdown, { op: "addPage", slug: "my-pipeline", title: "My pipeline", icon: "chart" });
    assert.ok("markdown" in added);
    await w.fn.savePersonal.handler(w.ctx, { object: "account", recipeId: "canon-base", markdown: added.markdown, baseMarkdown: base, layerRevision: 1 });
    assert.ok((await w.recipes.workspacePages.handler(w.ctx, {})).some((p: { slug: string }) => p.slug === "my-pipeline"));
    assert.equal((await w.recipes.workspacePage.handler(w.ctx, { slug: "my-pipeline" })).title, "My pipeline");
    const [version] = await w.fn.personalVersions.handler(w.ctx, {});
    assert.equal(version.isOwn, true);
    assert.deepEqual(plain(version.pages), [{ slug: "my-pipeline", title: "My pipeline" }]);
    const renamed = added.markdown.replace("# My pipeline {", "# My edited pipeline {");
    await w.fn.savePersonal.handler(w.ctx, { object: "my-pipeline", recipeId: "canon-base", markdown: renamed, baseMarkdown: base, layerRevision: 0 });
    assert.equal((await w.recipes.workspacePage.handler(w.ctx, { slug: "my-pipeline" })).title, "My edited pipeline");
    user._id = "other";
    assert.deepEqual(plain(await w.fn.personalVersions.handler(w.ctx, { all: true })), []);
    await w.fn.resetPersonal.handler(w.ctx, { object: "my-pipeline", layerId: version._id });
    assert.ok(!(await w.recipes.workspacePages.handler(w.ctx, {})).some((p: { slug: string }) => p.slug === "my-pipeline"));
    assert.equal(await w.recipes.workspacePage.handler(w.ctx, { slug: "my-pipeline" }), null);
    assert.notEqual((await w.recipes.recordPage.handler(w.ctx, { object: "account" })).sections.find((s: { component: string }) => s.component === "history").collapsed, true);
    user._id = "user"; user.orgId = "elsewhere";
    assert.notEqual((await w.recipes.recordPage.handler(w.ctx, { object: "account" })).sections.find((s: { component: string }) => s.component === "history").collapsed, true);
    user.orgId = "org";
    const versions = await w.fn.personalVersions.handler(w.ctx, {});
    assert.equal(versions.length, 2);
    const standalone = versions.find((v: { target: { key: string } }) => v.target.key === "my-pipeline");
    await w.fn.resetPersonal.handler(w.ctx, { object: "my-pipeline", layerId: standalone._id });
    assert.equal(await w.recipes.workspacePage.handler(w.ctx, { slug: "my-pipeline" }), null);
    assert.deepEqual(plain(await w.recipes.workspacePages.handler(w.ctx, {})), []);
    assert.equal((await w.recipes.recordPage.handler(w.ctx, { object: "account" })).sections.find((s: { component: string }) => s.component === "history").collapsed, true);
    await assert.rejects(w.fn.promotionBase.handler(w.ctx, { layerId: w.db.rows("pageLayers")[0]._id }));
    for (let i = 0; i < 19; i++) await w.db.insert("pageLayers", { orgId: "org", userId: "user", target: { point: "workspace.pages", key: `p${i}` } });
    await assert.rejects(w.fn.savePersonal.handler(w.ctx, { object: "contact", recipeId: "canon-base", markdown: base, baseMarkdown: base, layerRevision: 0 }), /20/);
    await w.fn.resetPersonal.handler(w.ctx, { object: "account" });
    assert.equal(w.db.rows("pageLayers").length, 19);
  } finally { user.role = "admin"; user._id = "user"; user.orgId = "org"; }
});

test("personal layers rebase clean changes and retain their version on conflict; promotion records its author and removes the layer", async () => {
  const w = workspace();
  const { recipeId } = await w.fn.customize.handler(w.ctx, { recipeId: "canon-base" });
  await w.recipes.enableContribution.handler(w.ctx, { point: "account.page", recipeId, key: "page" });
  const base = (await w.fn.markdown.handler(w.ctx, { recipeId })).markdown;
  const ours = base.replace("## History {section=history}", "## My history {section=history}");
  assert.notEqual(ours, base);
  await w.fn.savePersonal.handler(w.ctx, { object: "account", recipeId, markdown: ours, baseMarkdown: base, layerRevision: 0 });
  const theirs = base.replace("## Contact {section=header}", "## Workspace contact {section=header}");
  assert.notEqual(theirs, base);
  await w.fn.save.handler(w.ctx, { recipeId, markdown: theirs, baseRevision: 1, note: "Pencil: Rename contact" });
  const attribution = async () => (await w.recipes.forOrg.handler(w.ctx, { includePencilAttribution: true })).available.find((r: { id: string }) => r.id === recipeId).pencilAttribution;
  assert.deepEqual(plain(await attribution()), { kind: "pencil", by: "Riley", at: w.db.rows("recipeMarkdownRevisions").at(-1)?.createdAt });
  const rebased = await w.fn.personal.handler(w.ctx, { object: "account", recipeId });
  assert.equal(rebased.conflict, false);
  assert.ok(rebased.markdown.includes("My history"));
  assert.ok(rebased.markdown.includes("Workspace contact"));
  const id = w.db.rows("pageLayers")[0]._id;
  const promoted = await w.fn.promotionBase.handler(w.ctx, { layerId: id });
  await w.fn.save.handler(w.ctx, { recipeId, markdown: promoted.markdown, baseRevision: promoted.baseRevision, note: `Promoted from ${promoted.name}` });
  await w.fn.removePromoted.handler(w.ctx, { layerId: id, revision: promoted.revision });
  assert.equal(w.db.rows("pageLayers").length, 0);
  assert.equal(w.db.rows("recipeMarkdownRevisions").at(-1)?.note, "Promoted from Riley");
  assert.deepEqual(plain(await attribution()), { kind: "promotion", from: "Riley", at: w.db.rows("recipeMarkdownRevisions").at(-1)?.createdAt });
  const { rebaseLayer } = loadConvex(["lib/pageLayers.ts"])["lib/pageLayers.ts"] as unknown as { rebaseLayer: (layer: { markdown: string; baseMarkdown: string }, current: string) => { markdown: string; conflict: boolean } };
  const conflict = rebaseLayer({ baseMarkdown: "a\nb\nc", markdown: "a\nmine\nc" }, "a\ntheirs\nc");
  assert.equal(conflict.conflict, true);
  assert.equal(conflict.markdown, "a\nmine\nc");
});

test("workflow context resolves personal markdown and refuses agents", async () => {
  const w = workspace();
  const base = FIRST_PARTY_MARKDOWN["canon-base"];
  const { apply } = await import("../recipes/md/edit.ts");
  const edit = apply(base, { op: "setCollapsed", object: "contact", section: { component: "history" }, collapsed: true });
  assert.ok("markdown" in edit);
  await w.fn.savePersonal.handler(w.ctx, { object: "contact", recipeId: "canon-base", markdown: edit.markdown, baseMarkdown: base, layerRevision: 0 });
  const context = await w.fn.workflowBases.handler(w.ctx, {});
  assert.equal(context.pages.find((p: { target: string }) => p.target === "contact").markdown, edit.markdown);
  assert.equal(context.pages.find((p: { target: string }) => p.target === "contact").layerRevision, 1);
  const agent = loadConvex(["workspaceRecipes.ts"], { "lib/recipeCaller.ts": (real) => ({ ...real, callerOf: async () => ({ user, agent: { id: "agent" } }) }) });
  await assert.rejects(agent["workspaceRecipes.ts"].workflowBases.handler(w.ctx, {}), /Sign in/);
});

test("role promotion applies only to the destination role, keeps personal precedence and can be reset", async () => {
  let viewer = user;
  let agent: string | null = null;
  const roleMods = loadConvex(["workspaceRecipes.ts", "recipes.ts", "lib/recipes.ts"], {
    "lib.ts": (real) => ({ ...real, getCurrentUser: async () => viewer, requireUser: async () => viewer, agentClientOf: async () => agent }),
  });
  const w = workspace(roleMods);
  const jordan = { ...user, _id: "jordan", name: "Jordan", role: "rep", isActive: true };
  const ae = { ...jordan, _id: "ae", role: "role_aes" };
  await w.db.insert("orgRoles", { orgId: user.orgId, key: ae.role, name: "AEs", base: "rep", capabilities: [] });
  await w.db.insert("users", jordan);
  await w.db.insert("users", ae);
  const teammate = { ...jordan, _id: "teammate", name: "Avery" };
  await w.db.insert("users", teammate);
  const base = FIRST_PARTY_MARKDOWN["canon-base"];
  const { apply } = await import("../recipes/md/edit.ts");
  const edit = apply(base, { op: "setCollapsed", object: "account", section: { component: "history" }, collapsed: true });
  assert.ok("markdown" in edit);
  const add = apply(edit.markdown, { op: "addPage", slug: "ae-pipeline", title: "AE pipeline", icon: "chart" });
  assert.ok("markdown" in add);
  viewer = jordan;
  await w.fn.savePersonal.handler(w.ctx, { object: "account", recipeId: "canon-base", markdown: add.markdown, baseMarkdown: base, layerRevision: 0 });
  const args = { layerId: w.db.rows("pageLayers")[0]._id, target: { kind: "role", roleKey: ae.role } };
  const previewArgs = { layerId: args.layerId, promoteTarget: args.target };
  assert.equal(await w.fn.previewPromote.handler(w.ctx, previewArgs), null);
  await assert.rejects(w.fn.promote.handler(w.ctx, args), /admin or manager/);

  viewer = { ...user, role: "manager" };
  agent = "automation";
  assert.equal(await w.fn.previewPromote.handler(w.ctx, previewArgs), null);
  await assert.rejects(w.fn.promote.handler(w.ctx, args), /admin or manager/);
  agent = null;
  await assert.rejects(w.fn.promote.handler(w.ctx, { ...args, target: { kind: "role", roleKey: "role_elsewhere" } }), /no role/);
  const preview = await w.fn.previewPromote.handler(w.ctx, previewArgs);
  assert.deepEqual(plain(preview.previews), [{
    roleKey: ae.role, roleName: "AEs", memberCount: 1, allowedActions: [], hiddenActions: [], readOnlyFields: [], hiddenFields: [],
  }]);
  await assert.rejects(w.fn.promote.handler(w.ctx, { ...args, stamp: "stale" }), /changed/);
  assert.equal((await w.fn.promote.handler(w.ctx, { ...args, stamp: preview.stamp })).blocked, false);
  assert.deepEqual(w.db.rows("pageLayers").map((layer) => layer._id), [args.layerId]);
  assert.equal(w.db.rows("rolePageLayers")[0].note, "Promoted from Jordan");
  assert.equal(w.db.rows("operationAuditLog")[0].operation, "page_layer.promote_to_role");

  const history = async () => (await w.recipes.recordPage.handler(w.ctx, { object: "account" })).sections.find((section: { component: string }) => section.component === "history");
  assert.notEqual((await history()).collapsed, true, "the manager's workspace page is unchanged");
  assert.equal(await w.recipes.workspacePage.handler(w.ctx, { slug: "ae-pipeline" }), null);
  viewer = jordan;
  assert.equal((await history()).collapsed, true, "the author keeps their original personal page");
  viewer = teammate;
  assert.notEqual((await history()).collapsed, true, "another rep outside the destination role keeps the workspace page");
  viewer = ae;
  assert.equal((await history()).collapsed, true);
  assert.ok((await w.recipes.workspacePages.handler(w.ctx, {})).some((page: { slug: string }) => page.slug === "ae-pipeline"));
  assert.equal((await w.recipes.workspacePage.handler(w.ctx, { slug: "ae-pipeline" })).title, "AE pipeline");
  const personal = apply(add.markdown, { op: "setCollapsed", object: "account", section: { component: "history" }, collapsed: false });
  assert.ok("markdown" in personal);
  await w.fn.savePersonal.handler(w.ctx, { object: "account", recipeId: "canon-base", markdown: personal.markdown, baseMarkdown: base, layerRevision: 0 });
  assert.notEqual((await history()).collapsed, true, "the AE's personal layer takes precedence");

  const aeLayer = w.db.rows("pageLayers").find((layer) => layer.userId === ae._id);
  assert.ok(aeLayer);
  viewer = user;
  const promoted = await w.fn.promote.handler(w.ctx, { layerId: aeLayer._id, target: args.target });
  assert.equal(promoted.conflict, false);
  assert.equal(promoted.blocked, false);
  assert.deepEqual(w.db.rows("pageLayers").map((layer) => layer._id), [args.layerId], "an author covered by the role page no longer needs a personal version");
  viewer = ae;
  assert.notEqual((await history()).collapsed, true, "the updated role page carries the promoted AE edit");

  const roleVersion = w.db.rows("rolePageLayers")[0];
  const reset = { layerId: roleVersion._id, revision: roleVersion.revision };
  await assert.rejects(w.fn.resetRole.handler(w.ctx, reset));
  viewer = { ...ae, orgId: "different" };
  assert.notEqual((await history()).collapsed, true, "an identical role key in another workspace has no effect");
  viewer = user;
  await w.fn.resetRole.handler(w.ctx, reset);
  viewer = ae;
  assert.equal(await w.recipes.workspacePage.handler(w.ctx, { slug: "ae-pipeline" }), null);
  assert.deepEqual(w.db.rows("pageLayers").map((layer) => layer._id), [args.layerId], "reset leaves the original author's version in place");
});

test("a team's version of a page merges over its members' role's, under their own, and goes with the team", async () => {
  const person = (id: string, role: string) => ({ ...user, _id: id, name: id, role, isActive: true });
  const jordan = person("jordan", "rep"), avery = person("avery", "rep"), lead = person("lead", "manager"), solo = person("solo", "manager");
  let viewer = user;
  const mods = loadConvex(["workspaceRecipes.ts", "recipes.ts", "lib/recipes.ts", "permissions.ts"], {
    "lib.ts": (real) => ({ ...real, getCurrentUser: async () => viewer, requireUser: async () => viewer, requireAdmin: async () => viewer, agentClientOf: async () => null }),
  });
  const w = workspace(mods);
  for (const p of [jordan, avery, lead, solo]) await w.db.insert("users", p);
  const west = await w.db.insert("teamGroups", { orgId: "org", name: "West", managerId: lead._id, memberIds: [jordan._id, avery._id], createdAt: 1 });
  const east = await w.db.insert("teamGroups", { orgId: "org", name: "East", memberIds: [avery._id], createdAt: 1 });
  const elsewhere = await w.db.insert("teamGroups", { orgId: "org2", name: "Else", memberIds: [], createdAt: 1 });
  const { apply } = await import("../recipes/md/edit.ts");
  const base = FIRST_PARTY_MARKDOWN["canon-base"];
  const collapse = (md: string, component: "related" | "history" | "timeline", collapsed = true) => { const out = apply(md, { op: "setCollapsed", object: "account", section: { component }, collapsed }); assert.ok("markdown" in out); return out.markdown; };
  const target = { point: "account.page", key: "page" };
  const shared = (roleKey: string, markdown: string) => w.db.insert("rolePageLayers", { orgId: "org", roleKey, target, recipeId: "canon-base", markdown, baseMarkdown: base, revision: 1, note: "", updatedAt: 1 });
  const review = apply(collapse(base, "related"), { op: "addPage", slug: "pipeline-review", title: "Pipeline review", icon: "chart" });
  assert.ok("markdown" in review);
  await shared("rep", review.markdown);
  const page = async (as: typeof user) => {
    viewer = as;
    const { sections } = await w.recipes.recordPage.handler(w.ctx, { object: "account" });
    return ["related", "history"].map((c) => sections.find((s: { component: string }) => s.component === c).collapsed === true);
  };
  const save = async (as: typeof user, markdown: string, layerRevision = 0) => { viewer = as; return (await w.fn.savePersonal.handler(w.ctx, { object: "account", recipeId: "canon-base", markdown, baseMarkdown: base, layerRevision })).layerId; };
  const label = async (as: typeof user) => { viewer = as; return (await w.fn.personal.handler(w.ctx, { object: "account", recipeId: "canon-base" })).roleLabel; };

  const add = apply(collapse(base, "history"), { op: "addPage", slug: "west-pipeline", title: "West pipeline", icon: "chart" });
  assert.ok("markdown" in add);
  const layerId = await save(solo, add.markdown);
  viewer = user;
  const to = (teamId: string) => ({ layerId, target: { kind: "team", teamId } });
  await assert.rejects(w.fn.promote.handler(w.ctx, to(elsewhere)), /isn't in this workspace/);
  const preview = await w.fn.previewPromote.handler(w.ctx, { layerId, promoteTarget: to(west).target });
  assert.deepEqual(plain(preview.previews.map((p: { roleKey: string; memberCount: number }) => [p.roleKey, p.memberCount])), [["manager", 1], ["rep", 2]], "it previews the team's own members");
  await w.fn.promote.handler(w.ctx, { ...to(west), stamp: preview.stamp });
  assert.equal(w.db.rows("pageLayers").length, 1, "an author outside the team keeps their own version");
  assert.deepEqual([await page(jordan), await page(lead), await page(user)], [[true, true], [false, true], [false, false]], "the team's over the role's, and a lead is of the team");
  assert.deepEqual([await label(jordan), await label(solo), await label(user)], ["West (team)", null, null]);
  viewer = jordan;
  assert.ok((await w.recipes.workspacePages.handler(w.ctx, {})).some((p: { slug: string }) => p.slug === "west-pipeline"));
  assert.equal((await w.recipes.workspacePage.handler(w.ctx, { slug: "west-pipeline" })).title, "West pipeline");

  // A promotion the reviewer cut down leaves the author all they had.
  const jordans = await save(jordan, collapse((await w.fn.personal.handler(w.ctx, { object: "account", recipeId: "canon-base" })).markdown, "timeline"));
  viewer = user;
  const cut = await w.fn.previewPromote.handler(w.ctx, { layerId: jordans, promoteTarget: to(west).target });
  const { baseRevision, revision: layerRevision } = await w.fn.promotionBase.handler(w.ctx, { layerId: jordans, target: to(west).target });
  await w.fn.promote.handler(w.ctx, { layerId: jordans, target: to(west).target, stamp: cut.stamp, markdown: add.markdown, baseRevision, layerRevision });
  assert.ok(w.db.rows("pageLayers").some((l) => l._id === jordans));
  await w.db.delete(jordans);

  // In two teams, the first by name that has a version; their own version is on top.
  await shared(`team:${east}`, collapse(base, "related"));
  assert.deepEqual([await page(avery), await label(avery)], [[true, false], "East (team)"]);
  viewer = avery;
  assert.ok((await w.fn.personal.handler(w.ctx, { object: "pipeline-review", recipeId: "canon-base" })).hasWorkspace, "a page the role's version added is still theirs under a team's");
  viewer = jordan;
  const opened = (await w.fn.personal.handler(w.ctx, { object: "account", recipeId: "canon-base" })).markdown;
  await save(jordan, collapse(opened, "history", false));
  assert.deepEqual(await page(jordan), [true, false]);

  viewer = user;
  await mods["permissions.ts"].removeTeam.handler(w.ctx, { teamId: west });
  assert.deepEqual(w.db.rows("rolePageLayers").map((l) => l.roleKey), ["rep", `team:${east}`]);
  assert.deepEqual([await page(jordan), await page(lead)], [[true, false], [false, false]], "a deleted team's version goes with it");
});

test("setting a personal version aside serves the role or workspace page and keeps the row; switching or saving puts it back", async () => {
  let viewer = { ...user, _id: "jordan", name: "Jordan", role: "rep" };
  let agent: string | null = null;
  let previewing = false;
  const mods = loadConvex(["workspaceRecipes.ts", "recipes.ts", "lib/recipes.ts"], {
    "lib.ts": (real) => ({ ...real, getCurrentUser: async () => viewer, agentClientOf: async () => agent,
      requireUser: async () => { if (previewing) throw new Error("You are viewing as another member"); return viewer; } }),
  });
  const w = workspace(mods);
  await w.db.insert("users", viewer);
  const base = FIRST_PARTY_MARKDOWN["canon-base"];
  const { apply } = await import("../recipes/md/edit.ts");
  const mine = apply(base, { op: "setCollapsed", object: "account", section: { component: "history" }, collapsed: true });
  assert.ok("markdown" in mine);
  await w.db.insert("rolePageLayers", { orgId: "org", roleKey: "rep", target: { point: "account.page", key: "page" }, recipeId: "canon-base",
    markdown: base.replace(/(\{page=account\}[\s\S]*?)## History \{section=history\}/, "$1## Rep history {section=history}"), baseMarkdown: base, revision: 1, note: "", updatedAt: 1 });
  await w.fn.savePersonal.handler(w.ctx, { object: "account", recipeId: "canon-base", markdown: mine.markdown, baseMarkdown: base, layerRevision: 0 });
  const [layer] = w.db.rows("pageLayers");
  const history = async () => (await w.recipes.recordPage.handler(w.ctx, { object: "account" })).sections.find((s: { component: string }) => s.component === "history");
  assert.equal((await history()).collapsed, true);

  await w.fn.setPersonalActive.handler(w.ctx, { object: "account", layerId: layer._id, active: false });
  assert.deepEqual(w.db.rows("pageLayers").map((row) => [row._id, row.active, row.revision]), [[layer._id, false, 1]], "the row is kept, set aside");
  assert.notEqual((await history()).collapsed, true);
  assert.equal((await history()).title, "Rep history", "the role's page shows in its place");
  const shelf = await w.fn.personal.handler(w.ctx, { object: "account", recipeId: "canon-base" });
  assert.deepEqual([shelf.hasPersonal, shelf.personalActive, shelf.layerId, shelf.layerRevision, shelf.roleLabel, shelf.hasWorkspace], [true, false, layer._id, 1, "Rep", true]);
  const { pageOf } = await import("../recipes/kernel.ts");
  const { parseRecipe } = await import("../recipes/md/parse.ts");
  const historyIn = (markdown: string) => pageOf(parseRecipe(markdown).recipe, "account").find((s) => s.component === "history");
  assert.deepEqual([historyIn(shelf.markdown)?.title, historyIn(shelf.markdown)?.collapsed], ["Rep history", undefined], "the page the person sees is the role's");
  assert.equal(historyIn(shelf.personalMarkdown)?.collapsed, true, "their own version is still offered");

  await w.fn.setPersonalActive.handler(w.ctx, { object: "account", layerId: layer._id, active: true });
  assert.equal((await history()).collapsed, true, "switching back restores the person's version");
  await w.fn.setPersonalActive.handler(w.ctx, { object: "account", layerId: layer._id, active: false });
  await w.fn.savePersonal.handler(w.ctx, { object: "account", recipeId: "canon-base", markdown: shelf.personalMarkdown, baseMarkdown: base, layerRevision: 1 });
  assert.deepEqual(w.db.rows("pageLayers").map((row) => [row.active, row.revision]), [[true, 2]], "a save puts the person's version back in use");
  assert.equal((await history()).collapsed, true);

  const refused = (args: Record<string, unknown>) => assert.rejects(w.fn.setPersonalActive.handler(w.ctx, { object: "account", layerId: layer._id, active: false, ...args }));
  await refused({ object: "contact" });
  const owner = viewer;
  viewer = { ...owner, _id: "teammate" };
  await refused({});
  viewer = { ...owner, orgId: "elsewhere" };
  await refused({});
  viewer = owner;
  agent = "automation";
  await refused({});
  agent = null;
  previewing = true;
  await refused({});
  previewing = false;
  assert.equal(w.db.rows("pageLayers")[0].active, true, "no refused call changed the row");
});

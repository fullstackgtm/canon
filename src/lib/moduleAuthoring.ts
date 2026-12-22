/**
 * What an agent reads before it writes a module (docs/module-objects.md, D21): the module contract by topic, and a
 * small working module as files. Both are cut from docs/modules.md, which the image carries (next.config.ts), so
 * neither can say something the contract doesn't.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

/** The most text one answer holds; a longer topic comes in parts, split where its paragraphs end. */
const PART_CHARS = 16_000;
/** Canon's own workings and records of past work, which no module author needs. */
const SKIPPED = new Set(["history", "not-yet", "the-choke-point", "modules-canon-ships"]);
const START = "Start with canon_module starter. Save it with draft_save, whose problems name each path and what it takes. Then change it a piece at a time, reading the topic each piece is in. Fields, refs, access and sharing are under collections. What a list shows is under views, and buttons, forms and layout under ops and pages. A call that reads and writes in one step is under server-code.";

export const slugOf = (heading: string) => heading.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");

const outsideFences = (text: string) => { let fenced = false; return text.split("\n").map((line) => { if (/^\s*```/.test(line)) { fenced = !fenced; return false; } return !fenced; }); };

/** The doc's `## ` sections, each with its headings below it. */
export function sectionsOf(md: string): Array<{ topic: string; title: string; covers: string[]; text: string }> {
  const lines = md.split("\n"), open = outsideFences(md);
  const starts = lines.flatMap((l, i) => (open[i] && l.startsWith("## ") ? [i] : []));
  return starts.map((from, k) => {
    const to = starts[k + 1] ?? lines.length, title = lines[from].slice(3).trim();
    return { topic: slugOf(title), title, covers: lines.slice(from, to).flatMap((l, i) => (open[from + i] && l.startsWith("### ") ? [l.slice(4).trim()] : [])), text: lines.slice(from, to).join("\n").trim() };
  });
}

/** A text in parts of at most `max` characters, which join back to it. Cut at blank lines outside code, unless one block alone is longer. */
export function partsOf(text: string, max = PART_CHARS): string[] {
  const lines = text.split("\n"), open = outsideFences(text);
  const blocks: string[] = [];
  let from = 0;
  for (let i = 0; i < lines.length - 1; i++) if (open[i] && lines[i] === "") { blocks.push(`${lines.slice(from, i + 1).join("\n")}\n`); from = i + 1; }
  blocks.push(lines.slice(from).join("\n"));
  const parts: string[] = [];
  for (let block of blocks) {
    const last = parts.length - 1;
    if (last >= 0 && parts[last].length + block.length <= max) { parts[last] += block; continue; }
    for (; block.length > max; block = block.slice(max)) parts.push(block.slice(0, max));
    if (block || !parts.length) parts.push(block);
  }
  return parts;
}

let doc: string | null = null;
const contract = () => (doc ??= readFileSync(join(process.cwd(), "docs", "modules.md"), "utf8"));

/** With no topic, the topics; with one, a part of its text. */
export function authoringGuide(args: Record<string, unknown>) {
  const topics = sectionsOf(contract()).filter((s) => !SKIPPED.has(s.topic));
  if (args.topic === undefined) return { start: START, topics: topics.map(({ topic, title, covers, text }) => ({ topic, title, ...(covers.length ? { covers } : {}), parts: partsOf(text).length })) };
  const found = topics.find((s) => s.topic === args.topic);
  if (!found) throw new Error(`There is no topic ${String(args.topic)}. The topics: ${topics.map((s) => s.topic).join(", ")}.`);
  const parts = partsOf(found.text), part = args.part ?? 1;
  if (typeof part !== "number" || !Number.isInteger(part) || part < 1 || part > parts.length) throw new Error(`${found.topic} has ${parts.length === 1 ? "one part" : `parts 1 to ${parts.length}`}.`);
  return { topic: found.topic, title: found.title, part, parts: parts.length, text: parts[part - 1] };
}

/** The module docs/modules.md builds first, as its files, by the names the text gives them. */
export function starter() {
  const section = sectionsOf(contract()).find((s) => s.topic === "build-a-module-from-your-own-repository")!.text;
  const files = Object.fromEntries([...section.matchAll(/`hello\/([\w./]+)`[^\n]*(?:\n[^\n`]+)*\n\n```\w+\n([\s\S]*?)\n```/g)].map(([, name, text]) => [name, `${text}\n`]));
  return {
    files,
    next: "Give module.json an id of your own (@your-org/name), then canon_module draft_save { manifest: module.json, bundle: dist/module.js }. dist/module.js is one ES module that exports calls, with no imports: build it from server.ts with the kit, or write it by hand as it is here.",
  };
}

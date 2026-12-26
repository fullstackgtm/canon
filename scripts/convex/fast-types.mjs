/**
 * Makes the Convex CLI declare the type of our database as an interface in convex/_generated/dataModel.d.ts.
 *
 *   node --import ./scripts/convex/fast-types.mjs node_modules/convex/bin/main.js dev ...
 *   node scripts/convex/fast-types.mjs    puts the line right in the file a plain `convex dev` or `codegen` wrote
 *
 * Convex writes it as a mapped type. For every query(), mutation() and action() the compiler then compares all our
 * tables with themselves to infer something from `ctx`, about 12 ms each time for 2,700 functions. It never looks inside
 * an interface there. Both hold the same tables, fields and indexes. docs/dev-loop.md, "What a type check costs", has
 * the numbers.
 *
 * The CLI formats each file it generates with prettier before it compares it with the one on disk, so the change is made
 * to what prettier returns: the file on disk then already matches and is not written again on every push.
 */
import { readFileSync, writeFileSync } from "node:fs";
import Module from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const MAPPED = "export type DataModel = DataModelFromSchemaDefinition<typeof schema>;";
const INTERFACE = "export interface DataModel extends DataModelFromSchemaDefinition<typeof schema> {}";
const fast = (text) => text.replace(MAPPED, INTERFACE);

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const file = join(import.meta.dirname, "../../convex/_generated/dataModel.d.ts");
  writeFileSync(file, fast(readFileSync(file, "utf8")));
} else {
  const load = Module._load;
  let wrapped;
  Module._load = function (request, ...rest) {
    const m = load.call(this, request, ...rest);
    if (request !== "prettier") return m;
    return (wrapped ??= { ...m, format: async (...args) => fast(await m.format(...args)) });
  };
}

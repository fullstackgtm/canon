import assert from "node:assert/strict";
import test from "node:test";
import { narrowed } from "../convex/lib/accountSearch.ts";

test("typing on narrows a held page only when it holds every match, and never says that nothing matches", () => {
  const row = (name: string) => ({ name, domain: `${name.toLowerCase()}.test` });
  const page = (nextCursor: string | null, ...names: string[]) => ({ rows: names.map(row), total: names.length, nextCursor });
  const find = (q: string, held: Record<string, ReturnType<typeof page>>) => narrowed(q, (s) => held[s])?.rows.map((r) => r.name);
  assert.deepEqual(find("nort", { no: page(null, "North", "Nova") }), ["North"]);
  assert.equal(find("nort", { no: page("more", "North", "Nova") }), undefined, "a first page of more leaves matches out");
  assert.equal(find("nort", { nova: page(null, "North") }), undefined, "another search's page");
  assert.equal(find("nox", { no: page(null, "North", "Nova") }), undefined, "only the server says nothing matches");
  assert.equal(find("ilabs", { i: page(null, "İlabs", "Ilabs") }), undefined, "the service lowers İ to i, JavaScript does not");
});

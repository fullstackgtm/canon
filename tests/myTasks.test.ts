import assert from "node:assert/strict";
import test from "node:test";
import { FULL_PERMISSION } from "../convex/lib/access.ts";
import { dueCount, groupTasks, localDay } from "../src/lib/my-tasks.ts";
import { ownedTasks, taskListFor } from "../src/components/tasks/task-list.ts";

const t = (id: string, dueDate: string | null, status: string | null = "not_started", subject = id) => ({ id, subject, dueDate, status });

test("open tasks group by the viewer's day; done ones drop out; each group sorts by date then subject", () => {
  const groups = groupTasks(
    [t("late2", "2026-10-08"), t("later", "2026-10-12"), t("now-b", "2026-10-10", null, "b"), t("now-a", "2026-10-10", "waiting", "a"), t("late1", "2026-10-01"), t("open", null), t("done", "2026-10-01", "completed")],
    "2026-10-10",
  );
  assert.deepEqual(groups.overdue.map((x) => x.id), ["late1", "late2"]);
  assert.deepEqual(groups.today.map((x) => x.id), ["now-a", "now-b"]);
  assert.deepEqual(groups.upcoming.map((x) => x.id), ["later"]);
  assert.deepEqual(groups.none.map((x) => x.id), ["open"]);
  assert.equal(dueCount(groups), 4);
});

test("a live reassignment removes a task before the filtered list reloads", () => {
  const task = { id: "call", values: { ownerId: "seller" }, version: 1 };
  const reassigned = { ...task, values: { ownerId: "other" }, version: 2 };
  assert.deepEqual(ownedTasks([task], "seller"), [task]);
  assert.deepEqual(ownedTasks([reassigned], "seller"), []);
  assert.deepEqual(ownedTasks([{ ...task, values: {} }], "seller"), []);
});

test("localDay is the local calendar day, zero padded", () => {
  assert.equal(localDay(new Date(2026, 0, 5, 23, 59)), "2026-01-05");
});

test("My work and the due count follow preview and never fall back to the caller for a denied or incomplete read", () => {
  const me = { _id: "manager", orgId: "org" };
  const mine = { orgId: "org", scope: "scoped", preview: { asUserId: "seller" }, objects: { task: FULL_PERMISSION } };
  const desc = { readable: true, fields: ["ownerId", "status", "dueDate", "updatedAt"].map((apiName) => ({ apiName })) };
  for (const view of ["open", "done", { dueBy: "2026-12-15" }, { dueBy: "2026-12-15", list: true }] as const) {
    const list = taskListFor({ me, mine }, desc, view);
    assert.equal(list.state, "ready");
    assert.equal(list.query.filter.find((f) => f.field === "ownerId")?.value, "seller");
    assert.equal(list.preview, true);
    if (typeof view === "object") {
      assert.deepEqual(list.query.filter.find(f => f.field === "dueDate"), { field: "dueDate", op: "lte", value: view.dueBy });
      assert.equal(list.query.limit, "list" in view ? 200 : 1);
    }
    const caller = taskListFor({ me, mine: { ...mine, preview: null } }, desc, view);
    assert.equal(caller.query?.filter.find((f) => f.field === "ownerId")?.value, "manager");
    assert.equal(taskListFor({ me, mine }, undefined, view).state, "loading");
    const denied: NonNullable<Parameters<typeof taskListFor>[0]>["mine"][] = [
      { ...mine, orgId: "other" },
      { ...mine, orgId: undefined, scope: undefined },
      { ...mine, scope: "" },
      { ...mine, preview: { asUserId: "" } },
      { ...mine, objects: {} },
      { ...mine, objects: { task: { ...FULL_PERMISSION, read: false } } },
      { ...mine, objects: { task: { ...FULL_PERMISSION, fields: { ownerId: "hidden" } } } },
    ];
    for (const invalid of denied) {
      assert.deepEqual(taskListFor({ me, mine: invalid }, desc, view), { state: "unavailable", query: null });
    }
    for (const field of ["status", "ownerId", view === "done" ? "updatedAt" : "dueDate"]) {
      const fields = desc.fields.filter((f) => f.apiName !== field);
      assert.equal(taskListFor({ me, mine }, { ...desc, fields }, view).query, null);
    }
  }
});

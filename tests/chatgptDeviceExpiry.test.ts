import assert from "node:assert/strict";
import { test } from "node:test";
import { loadConvex, memoryDb } from "./convexHandlers.ts";

test("polling an abandoned ChatGPT code clears pending status without deleting a replacement", async () => {
  const userId = "users:owner";
  const modules = loadConvex(["chatgptAuth.ts", "chatgptAuthActions.ts"], {
    "lib.ts": (real) => ({ ...real, getCurrentUser: async () => ({ _id: userId }) }),
  });
  const auth = modules["chatgptAuth.ts"];
  const db = memoryDb({ chatgptAuth: [{
    _id: "chatgptAuth:attempt", userId, status: "pending", userCode: "OLD", deviceAuthId: "sealed", deviceExpiresAt: 1,
  }] });
  const runMutation = async (ref: unknown, args: unknown) => {
    const name = String(ref).split(".").at(-1)!;
    return auth[name].handler({ db }, args);
  };
  const poll = modules["chatgptAuthActions.ts"].poll;
  const ctx = { runQuery: () => auth.getRow.handler({ db }, { userId }), runMutation };
  assert.equal((await auth.status.handler({ db }, {})).status, "pending");
  await poll.handler({
    ...ctx,
    runMutation: async (ref: unknown, args: unknown) => {
      await db.patch("chatgptAuth:attempt", { userCode: "NEW", deviceExpiresAt: Date.now() + 60_000 });
      return runMutation(ref, args);
    },
  }, { userId, userCode: "OLD" });
  assert.equal((await auth.status.handler({ db }, {})).userCode, "NEW");

  await db.patch("chatgptAuth:attempt", { deviceExpiresAt: 1 });
  await poll.handler(ctx, { userId, userCode: "NEW" });
  assert.equal((await auth.status.handler({ db }, {})).status, "signed-out");

  const errorId = await db.insert("chatgptAuth", {
    userId, status: "error", error: "The sign-in code expired before it was approved. Start again.",
  });
  assert.equal((await auth.status.handler({ db }, {})).status, "signed-out");
  await db.patch(errorId, { error: "Connection failed" });
  assert.equal((await auth.status.handler({ db }, {})).status, "error");
});

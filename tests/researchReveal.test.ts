import assert from "node:assert/strict";
import test from "node:test";
import {
  availableScreens,
  requestedScreen,
  screenForKey,
} from "../src/app/start/research-reveal-state.ts";

test("navigation skips pending findings and reaches save with the first result", () => {
  assert.equal(screenForKey("offer", "End", availableScreens([])), null);
  const partial = availableScreens(["offer", "buyers"]);
  assert.equal(screenForKey("offer", "ArrowRight", partial), "buyers");
  assert.equal(screenForKey("buyers", "ArrowRight", partial), "waitlist");
  assert.equal(screenForKey("buyers", "Home", partial), "offer");
  assert.equal(screenForKey("buyers", "Tab", partial), null);
  assert.equal(screenForKey("team", "End", availableScreens(["team"])), "waitlist");
  assert.equal(requestedScreen("team-loading"), "team");
  assert.equal(requestedScreen("buyers-reveal"), "buyers");
  assert.equal(requestedScreen("waitlist"), "waitlist");
  assert.equal(requestedScreen("invalid"), null);
});

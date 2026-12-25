"use node";
/** Stopping synchronous work that a stranger's calendar could keep busy forever. Node only: convex/calendarFeedActions.ts. */
import { Script } from "node:vm";

const CALL = new Script("globalThis.__bounded()");

/** Run `work`, and throw when it takes longer than `timeout` ms. Only a script's own run can be stopped, so `work` goes in by name. One may run inside another. */
export function bounded<T>(work: () => T, timeout: number): T {
  const box = globalThis as { __bounded?: () => void };
  const outer = box.__bounded;
  let out: T | undefined;
  box.__bounded = () => { out = work(); };
  try {
    CALL.runInThisContext({ timeout });
  } finally {
    box.__bounded = outer;
  }
  return out as T;
}

import type { ErrorReport } from "../../convex/lib/errorText.ts";

/**
 * The parts of an error the server picks facts from (convex/lib/errorText.ts). `at` comes from a stack frame only:
 * V8 repeats the message at the top of the stack, and a message can quote anything.
 */
export function errorReport(error: unknown): ErrorReport {
  if (!(error instanceof Error)) return { message: "Error" };
  const stack = error.stack ?? "";
  const from = error.message ? stack.indexOf(error.message) : -1;
  const frames = from >= 0 ? stack.slice(from + error.message.length) : stack.startsWith(error.name) && error.message ? "" : stack;
  const digest = "digest" in error ? String(error.digest) : "";
  return {
    message: `${error.name}: ${error.message}`.slice(0, 2000),
    at: /^\s*(?:at |[^\s@]*@).*\/chunks\/(?:[\w~.-]+\/)?([\w~.-]+\.js:\d+:\d+)\)?$/m.exec(frames)?.[1],
    ...(digest ? { ref: digest } : {}),
  };
}

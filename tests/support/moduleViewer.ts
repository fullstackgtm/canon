import assert from "node:assert/strict";
import { createViewerSession, type ViewerTransport } from "../../src/lib/viewer-session.ts";

export function moduleViewer(handlers: { action?: (args: unknown) => unknown; mutation?: (args: unknown) => unknown } = {}) {
  const unexpected = () => assert.fail("Unexpected module request during render");
  const { session, revoke } = createViewerSession({
    query: unexpected,
    action: (async (_ref: unknown, args?: unknown) => (handlers.action ?? unexpected)(args)) as ViewerTransport["action"],
    mutation: (async (_ref: unknown, args?: unknown) => (handlers.mutation ?? unexpected)(args)) as ViewerTransport["mutation"],
  });
  return { session, revoke, useViewerSession: () => session };
}

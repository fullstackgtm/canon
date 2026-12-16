import assert from "node:assert/strict";
import { createViewerSession, type ViewerTransport } from "../../src/lib/viewer-session.ts";

const unexpected = () => assert.fail("Unexpected record request");

type Request<Args> = (ref: unknown, args: Args) => Promise<unknown>;

/** Exercise the real viewer lifetime with only the transport replaced. */
export function recordTransport<Args = Record<string, unknown>>(action: Request<Args> = unexpected, mutation: Request<Args> = unexpected): ViewerTransport {
  return { action, mutation, query: unexpected } as ViewerTransport;
}

export function recordViewer<Args = Record<string, unknown>>(action?: Request<Args>, mutation?: Request<Args>) {
  const lifetime = createViewerSession(recordTransport(action, mutation));
  return { ...lifetime, useViewerSession: () => lifetime.session };
}

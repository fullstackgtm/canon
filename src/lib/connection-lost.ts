/**
 * An action Convex's browser client gave up on because its connection restarted, as when a laptop wakes. It sends
 * queries and mutations again by itself, but not actions, and says so only in the error's text. Whether the server ran
 * the action is not known.
 */
const LOST = /^\[CONVEX A\([^)]*\)\] Connection lost while action was in flight/;
export const isConnectionLost = (cause: unknown): cause is Error => cause instanceof Error && LOST.test(cause.message);

/** For an action that may have changed something. */
export const LOST_ACTION = "The connection dropped before Canon got an answer. If you were changing something, check whether it went through before you try again.";

/** The same failure in words for the person, which every action of a viewer session ends with (viewer-session.ts). */
export class ConnectionLost extends Error {
  /** Whether it may be asked again without the person. */
  readonly repeatable: boolean;
  constructor({ read, repeatable }: { read: boolean; repeatable: boolean }, cause: Error) {
    super(read ? "The connection dropped while this was loading. Try again." : LOST_ACTION, { cause });
    this.name = "ConnectionLost";
    this.repeatable = repeatable;
  }
}

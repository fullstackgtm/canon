import { ConvexReactClient, type AuthTokenFetcher, type MutationOptions } from "convex/react";
import { getFunctionName, type ArgsAndOptions, type FunctionArgs, type FunctionReference, type OptionalRestArgs } from "convex/server";
import { READ_ACTIONS } from "@/lib/read-actions";
import { toast } from "@/lib/toast";

type Viewer = { userId: string; sessionId: string; orgId: string | null };
export type AuthSource = Viewer | null | "self-hosted";
type Recovery = "initial" | { attemptedSubject: string | undefined } | "paused";
type Claims = { sub?: unknown; sid?: unknown; org_id?: unknown; o?: { id?: unknown } };

// The SDK can confirm a cached token on every connection and reject every refresh.
function afterLoss(recovery: Recovery, subject: string | undefined): Recovery {
  if (recovery === "initial") return { attemptedSubject: subject };
  if (typeof recovery === "object" && recovery.attemptedSubject && subject && subject !== recovery.attemptedSubject) {
    return { attemptedSubject: subject };
  }
  return "paused";
}

function unverifiedClaims(token: string): Claims | undefined {
  try {
    const payload = token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
    const bytes = Uint8Array.from(atob(payload), char => char.charCodeAt(0));
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return undefined;
  }
}

export function unverifiedSubject(token: string) {
  const subject = unverifiedClaims(token)?.sub;
  return typeof subject === "string" && subject ? subject : undefined;
}

function matchesViewer(token: string, viewer: Viewer) {
  const claims = unverifiedClaims(token);
  if (!claims) return false;
  const direct = claims.org_id || null;
  const nested = claims.o?.id || null;
  return claims.sub === viewer.userId &&
    (claims.sid === undefined || claims.sid === viewer.sessionId) &&
    (!direct || !nested || direct === nested) &&
    (direct ?? nested) === viewer.orgId;
}

/** Bind only to a confirmed session. A missing or ended session invalidates the caller before return. */
export function observeConvexAuth(client: ConvexReactClient, onInvalidated: () => void): () => void {
  const signal = client instanceof SessionClient ? client.authSignal : undefined;
  if (!signal || signal.aborted) {
    onInvalidated();
    return () => {};
  }
  const invalidate = () => onInvalidated();
  signal.addEventListener("abort", invalidate, { once: true });
  return () => signal.removeEventListener("abort", invalidate);
}

const unconfirmed = "We couldn't confirm some requests. They may have completed. Check the original workspace before trying again.";

class SessionClient extends ConvexReactClient {
  private auth?: AbortController;
  private subject?: string;
  private authVersion = 0;
  private closing?: Promise<void>;
  private readonly pending = new Set<(reason: Error) => void>();
  private readonly reads = new Set<(reason: Error) => void>();

  constructor(
    url: string,
    readonly generation: number,
    private readonly source: AuthSource,
    private readonly recovery: Recovery,
    private readonly replace: (client: SessionClient, recovery: Recovery) => void,
  ) {
    // The SDK leaves its anonymous beforeunload listener installed after close().
    super(url, { unsavedChangesWarning: false });
  }

  get authSignal() {
    return this.auth?.signal;
  }

  get needsRetry() {
    return this.recovery === "paused";
  }

  override setAuth(fetchToken: AuthTokenFetcher, onChange?: (authenticated: boolean) => void) {
    const viewer = this.source;
    const version = ++this.authVersion;
    if (!viewer || this.closing || this.needsRetry) return onChange?.(false);
    const loseAuth = (subject = this.subject) => {
      if (version !== this.authVersion) return;
      if (viewer !== "self-hosted") void this.close();
      else if (this.auth) void this.retire(afterLoss(this.recovery, subject));
      else if (this.recovery !== "initial") void this.retire("paused");
      else {
        this.subject = undefined;
        this.authVersion++;
      }
      onChange?.(false);
    };
    super.setAuth(async options => {
      if (version !== this.authVersion) return null;
      if (viewer === "self-hosted") {
        const token = await fetchToken(options).catch(() => null);
        if (version !== this.authVersion) return null;
        if (!token) {
          if (this.auth && options.forceRefreshToken) loseAuth();
          return token;
        }
        const subject = unverifiedSubject(token);
        if (subject) {
          // A refresh that changes users can succeed without an SDK auth-change callback.
          if (this.auth && this.subject && this.subject !== subject) {
            loseAuth(subject);
            return null;
          }
          this.subject = subject;
        }
        return token;
      }
      // On a role change, Convex's own retry skips auth confirmation if it gets the previous token.
      for (const forceRefreshToken of options.forceRefreshToken ? [true] : [false, true]) {
        const token = await fetchToken({ forceRefreshToken });
        if (version !== this.authVersion) return null;
        if (token && matchesViewer(token, viewer)) return token;
      }
      loseAuth();
      return null;
    }, authenticated => {
      if (!authenticated) return loseAuth();
      if (version !== this.authVersion) return;
      this.auth ??= new AbortController();
      onChange?.(true);
    });
  }

  override clearAuth() {
    if (this.closing) return;
    if (this.source === "self-hosted" && this.auth) {
      void this.close();
      return;
    }
    // React also clears auth just before reinstalling it for a role change or StrictMode replay.
    const version = ++this.authVersion;
    queueMicrotask(() => {
      if (version === this.authVersion) void this.close();
    });
  }

  override mutation<M extends FunctionReference<"mutation">>(
    ref: M, ...args: ArgsAndOptions<M, MutationOptions<FunctionArgs<M>>>
  ) {
    return this.track(() => super.mutation(ref, ...args), this.pending);
  }

  override action<A extends FunctionReference<"action">>(ref: A, ...args: OptionalRestArgs<A>) {
    return this.track(() => super.action(ref, ...args), READ_ACTIONS.has(getFunctionName(ref)) ? this.reads : this.pending);
  }

  private readonly warnBeforeUnload = (event: BeforeUnloadEvent) => {
    event.preventDefault();
    event.returnValue = true;
  };

  /** `pending` is work the person could lose, which warns before the page unloads and when the session ends; `reads` is not. */
  private track<T>(start: () => Promise<T>, requests: Set<(reason: Error) => void>): Promise<T> {
    if (this.closing) return Promise.reject(new Error("This session has ended. The request was not sent."));
    const request = start();
    return new Promise<T>((resolve, reject) => {
      if (requests === this.pending && !requests.size) window.addEventListener("beforeunload", this.warnBeforeUnload);
      requests.add(reject);
      void request.finally(() => {
        requests.delete(reject);
        if (!this.pending.size) window.removeEventListener("beforeunload", this.warnBeforeUnload);
      }).then(resolve, reject);
    });
  }

  override close() {
    return this.retire("initial");
  }

  private retire(next: Recovery) {
    if (this.closing) return this.closing;
    this.authVersion++;
    this.closing = super.close();
    this.auth?.abort();
    // Convex closes the socket but never settles the outstanding action and mutation promises.
    for (const reject of this.reads) reject(new Error("This session has ended."));
    this.reads.clear();
    if (this.pending.size) {
      window.removeEventListener("beforeunload", this.warnBeforeUnload);
      for (const reject of this.pending) reject(new Error(unconfirmed));
      this.pending.clear();
      void toast.warning(unconfirmed);
    }
    if (this.source === "self-hosted") this.replace(this, next);
    return this.closing;
  }
}

// StrictMode resubscribes immediately. React Activity can keep the component's state
// while detached, so the next snapshot must replace a client that has actually closed.
export function convexClientLifetime(url: string, source: AuthSource) {
  let client: SessionClient | undefined;
  let generation = 0;
  let recovery: Recovery = "initial";
  let notify: (() => void) | undefined;
  function replace(previous: SessionClient, next: Recovery) {
    if (previous !== client) return;
    client = undefined;
    recovery = next;
    notify?.();
  }
  return {
    current: () => client ??= new SessionClient(url, ++generation, source, recovery, replace),
    subscribe: (onChange: () => void) => {
      notify = onChange;
      return () => {
        notify = undefined;
        queueMicrotask(() => {
          if (notify) return;
          void client?.close();
          client = undefined;
        });
      };
    },
  };
}

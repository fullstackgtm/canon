import { ConvexReactClient, type AuthTokenFetcher, type MutationOptions } from "convex/react";
import type { ArgsAndOptions, FunctionArgs, FunctionReference, OptionalRestArgs } from "convex/server";
import { toast } from "@/lib/toast";

type Viewer = { userId: string; sessionId: string; orgId: string | null };

// Convex verifies the JWT. This check keeps a late Clerk refresh on the client that requested it.
function matchesViewer(token: string, viewer: Viewer) {
  try {
    const payload = token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
    const bytes = Uint8Array.from(atob(payload), char => char.charCodeAt(0));
    const claims: { sub?: unknown; sid?: unknown; org_id?: unknown; o?: { id?: unknown } } =
      JSON.parse(new TextDecoder().decode(bytes));
    const direct = claims.org_id || null;
    const nested = claims.o?.id || null;
    return claims.sub === viewer.userId &&
      (claims.sid === undefined || claims.sid === viewer.sessionId) &&
      (!direct || !nested || direct === nested) &&
      (direct ?? nested) === viewer.orgId;
  } catch {
    return false;
  }
}

const unconfirmed = "We couldn't confirm some requests. They may have completed. Check the original workspace before trying again.";

class HostedConvexClient extends ConvexReactClient {
  private readonly viewer: Viewer | null;
  private authVersion = 0;
  private closing?: Promise<void>;
  private readonly pending = new Set<(reason: Error) => void>();

  constructor(url: string, viewer: Viewer | null) {
    // The SDK leaves its anonymous beforeunload listener installed after close().
    super(url, { unsavedChangesWarning: false });
    this.viewer = viewer;
  }

  override setAuth(fetchToken: AuthTokenFetcher, onChange?: (authenticated: boolean) => void) {
    const viewer = this.viewer;
    if (!viewer || this.closing) return onChange?.(false);
    const version = ++this.authVersion;
    const report = (authenticated: boolean) => {
      if (version !== this.authVersion) return;
      if (!authenticated) void this.close();
      onChange?.(authenticated);
    };
    super.setAuth(async options => {
      if (version !== this.authVersion) return null;
      // On a role change, Convex's own retry skips auth confirmation if it gets the previous token.
      for (const forceRefreshToken of options.forceRefreshToken ? [true] : [false, true]) {
        const token = await fetchToken({ forceRefreshToken });
        if (version !== this.authVersion) return null;
        if (token && matchesViewer(token, viewer)) return token;
      }
      // Stop this queue before Convex can resume anonymously.
      report(false);
      return null;
    }, report);
  }

  override clearAuth() {
    // React also clears auth just before reinstalling it for a role change or StrictMode replay.
    const version = ++this.authVersion;
    queueMicrotask(() => {
      if (version === this.authVersion) void this.close();
    });
  }

  override mutation<M extends FunctionReference<"mutation">>(
    ref: M, ...args: ArgsAndOptions<M, MutationOptions<FunctionArgs<M>>>
  ) {
    return this.track(() => super.mutation(ref, ...args));
  }

  override action<A extends FunctionReference<"action">>(ref: A, ...args: OptionalRestArgs<A>) {
    return this.track(() => super.action(ref, ...args));
  }

  private readonly warnBeforeUnload = (event: BeforeUnloadEvent) => {
    event.preventDefault();
    event.returnValue = true;
  };

  private track<T>(start: () => Promise<T>): Promise<T> {
    if (this.closing) return Promise.reject(new Error("This session has ended. The request was not sent."));
    const request = start();
    return new Promise<T>((resolve, reject) => {
      if (!this.pending.size) window.addEventListener("beforeunload", this.warnBeforeUnload);
      this.pending.add(reject);
      void request.finally(() => {
        this.pending.delete(reject);
        if (!this.pending.size) window.removeEventListener("beforeunload", this.warnBeforeUnload);
      }).then(resolve, reject);
    });
  }

  override close() {
    if (this.closing) return this.closing;
    this.authVersion++;
    this.closing = super.close();
    // Convex closes the socket but never settles the outstanding action and mutation promises.
    if (this.pending.size) {
      window.removeEventListener("beforeunload", this.warnBeforeUnload);
      for (const reject of this.pending) reject(new Error(unconfirmed));
      this.pending.clear();
      void toast.warning(unconfirmed);
    }
    return this.closing;
  }
}

// StrictMode resubscribes immediately. React Activity can keep the component's state
// while detached, so the next snapshot must replace a client that has actually closed.
export function hostedClientLifetime(url: string, viewer: Viewer | null) {
  let client: HostedConvexClient | undefined;
  let mounted = false;
  return {
    current: () => client ??= new HostedConvexClient(url, viewer),
    subscribe: () => {
      mounted = true;
      return () => {
        mounted = false;
        queueMicrotask(() => {
          if (mounted) return;
          void client?.close();
          client = undefined;
        });
      };
    },
  };
}

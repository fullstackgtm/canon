import type { Action, ExternalToast } from "sonner";
import type { ViewerSession } from "./viewer-session";

type ToastApi = typeof import("sonner").toast;
const targets = new WeakMap<ViewerSession, string>();

/** The root toaster outlives every viewer. A separate target also isolates Sonner's queued renders. */
export function bindViewerToasts(session: ViewerSession, signal: AbortSignal, target: string, toast: ToastApi) {
  if (!session.isActive() || signal.aborted) return;
  targets.set(session, target);
  const clear = () => {
    signal.removeEventListener("abort", clear);
    if (targets.get(session) !== target) return;
    targets.delete(session);
    for (const notice of toast.getToasts()) {
      if ("toasterId" in notice && notice.toasterId === target) toast.dismiss(notice.id);
    }
  };
  signal.addEventListener("abort", clear, { once: true });
  return clear;
}

export function viewerToast(session: ViewerSession) {
  function send(kind: "success" | "error" | "info" | "warning" | "message") {
    return async (message: Parameters<ToastApi["message"]>[0], options?: ExternalToast) => {
      const target = targets.get(session);
      if (!target || !session.isActive()) return;
      const { toast } = await import("sonner");
      const current = () => session.isActive() && targets.get(session) === target;
      if (!current()) return;
      function guard(action: ExternalToast["action"]) {
        if (!action || typeof action !== "object" || !("onClick" in action)) return action;
        return { ...action, onClick: (event) => { if (current()) action.onClick(event); } } satisfies Action;
      }
      return toast[kind](message, {
        ...options,
        toasterId: target,
        id: options?.id === undefined ? undefined : target + ":" + options.id,
        action: guard(options?.action),
        cancel: guard(options?.cancel),
        onDismiss: (item) => { if (current()) options?.onDismiss?.(item); },
        onAutoClose: (item) => { if (current()) options?.onAutoClose?.(item); },
      });
    };
  }

  return {
    success: send("success"),
    error: send("error"),
    info: send("info"),
    warning: send("warning"),
    message: send("message"),
  };
}

"use client";

import { useViewerSession } from "@/components/shell/viewer-session";

import type { FunctionArgs, FunctionReturnType } from "convex/server";
import { api } from "../../../convex/_generated/api";

/** `objects.writeScoped`, the one path every task edit takes, so history and receipts record it. */
export function useTaskWrite() {
  const session = useViewerSession();
  return (
    args: FunctionArgs<typeof api.objects.writeScoped>,
    publish: (result: FunctionReturnType<typeof api.objects.writeScoped>) => undefined,
    onError: (cause: unknown) => undefined,
  ) => session.run((client) => client.action(api.objects.writeScoped, args), publish, onError);
}

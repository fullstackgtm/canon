"use client";

import { api } from "../../../convex/_generated/api";
import { useOptionalQuery } from "@/lib/use-optional-query";

export function useDealStages(enabled: boolean) {
  const deal = useOptionalQuery(api.objects.describe, enabled ? { object: "deal", includeMethods: false } : "skip");
  const stage = deal?.fields.find((field) => field.apiName === "stage");
  return stage && "options" in stage ? stage.options : undefined;
}

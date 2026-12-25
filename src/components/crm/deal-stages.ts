"use client";

import { useQuery } from "convex/react";
import { api } from "../../../convex/_generated/api";
import { dealStagePath } from "@/components/records/deal-stage-path";
import { useViewerSnapshot } from "@/components/shell/viewer-snapshot";

/** The stages a deal can move to from a list, its closed ones last, and which of its fields the viewer may change. */
export function useDealStages(stage: string | null) {
  const { mine } = useViewerSnapshot();
  const pipelines = useQuery(api.pipelines.list, {});
  const description = useQuery(api.objects.describe, { object: "deal", includeMethods: false });
  const steps = pipelines ? dealStagePath(pipelines, stage ?? undefined).steps : [];
  return {
    options: steps.filter((s) => s.active || s.selected).map((s) => ({ value: s.value, label: s.label })),
    labelOf: (value: string) => steps.find((s) => s.value === value)?.label ?? value,
    may: (field: string) => Boolean(description?.writable) && Boolean(description?.fields.some((f) => f.apiName === field)) && !description?.readOnlyFields.includes(field) && !mine.preview,
  };
}

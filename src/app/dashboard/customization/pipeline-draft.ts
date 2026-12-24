import type { PipelineStage } from "../../../../convex/lib/pipelines";

export type DraftStage = Omit<PipelineStage, "value"> & { removed?: boolean } & (
  | { value: string }
  | { value: null; clientId: string }
);

export const stageId = (stage: DraftStage) => stage.value === null ? stage.clientId : stage.value;

export function addStage(stages: DraftStage[]) {
  const clientId = crypto.randomUUID();
  const stage: DraftStage = { clientId, active: true, value: null, label: "", probability: 10, forecastCategory: "pipeline" };
  return { stages: [...stages, stage], initial: clientId };
}

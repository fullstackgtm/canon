/**
 * Canon's own reviews of a transition (docs/modules.md, "Reviews"): what a person must look at, on a page Canon draws,
 * before a move runs. A transition names one (`review`); Canon owns the code behind the name, and refuses the move
 * without the proof its review signs.
 */
import type { ModuleManifest } from "./manifest.ts";

/** Each review, with the views and indexes of the module it reads: a module that names it declares them. */
export const TRANSITION_REVIEWS = {
  "sequence.variables.v1": {
    label: "Review every recipient's message variables",
    collection: "sequences",
    views: ["steps.forSequence", "enrollments.forSequence"],
    index: { collection: "enrollments", name: "bySequenceState" },
  },
} as const satisfies Record<string, { label: string; collection: string; views: readonly string[]; index: { collection: string; name: string } }>;
export type TransitionReview = keyof typeof TRANSITION_REVIEWS;
export const TRANSITION_REVIEW_NAMES = Object.keys(TRANSITION_REVIEWS) as TransitionReview[];

/** Moves that are always reviewed, whatever an installed manifest says: versions stored before `review` existed don't name theirs. */
const ALWAYS: Readonly<Record<string, TransitionReview>> = { "@canon/sequences sequence.launch": "sequence.variables.v1" };

/** The review a move needs, or null. */
export const reviewOf = (m: Pick<ModuleManifest, "id" | "machines">, machine: string, transition: string): TransitionReview | null =>
  ALWAYS[`${m.id} ${machine}.${transition}`] ?? m.machines?.[machine]?.transitions[transition]?.review ?? null;

/** Whether any of a module's moves needs `review`: its reads are for such a module alone. */
export const namesReview = (m: Pick<ModuleManifest, "id" | "machines">, review: TransitionReview): boolean =>
  Object.entries(m.machines ?? {}).some(([machine, mc]) => Object.keys(mc.transitions).some((t) => reviewOf(m, machine, t) === review));

/** What is wrong with the reviews a manifest names: each needs its module's views and index, and a person. */
export function reviewProblems(m: ModuleManifest): string[] {
  return Object.entries(m.machines ?? {}).flatMap(([machine, mc]) => Object.entries(mc.transitions).flatMap(([name, t]) => {
    if (!t.review) return [];
    const at = `machines.${machine}.transitions.${name}.review`, r = TRANSITION_REVIEWS[t.review];
    return [
      ...(t.agent !== "human" || t.system || !t.roles.length ? [`${at} is a person's: the transition needs agent "human" and a role`] : []),
      ...(t.args || t.evidence ? [`${at} replaces the transition's dialog: it can't also take args or evidence`] : []),
      ...(m.pages.some((p) => p.onOpen?.machine === machine && p.onOpen.transition === name) ? [`${at} is a person's: a page's onOpen can't run the transition`] : []),
      ...(mc.collection !== r.collection ? [`${at} reviews a doc of ${r.collection}, not ${mc.collection}`] : []),
      ...r.views.filter((v) => !m.views[v]).map((v) => `${at} reads the view ${v}, which the module doesn't declare`),
      ...(m.collections[r.index.collection]?.indexes[r.index.name] ? [] : [`${at} reads the index ${r.index.name} of ${r.index.collection}, which the module doesn't declare`]),
    ];
  }));
}

export const CARD_LABELS = {
  offer: "Your company",
  market: "Your market",
  buyers: "Who buys it",
  team: "Your team and setup",
  plan: "How to differentiate",
};
export type CardId = keyof typeof CARD_LABELS;
export const CARD_IDS = Object.keys(CARD_LABELS) as CardId[];
export function isCardId(id: string): id is CardId {
  return Object.hasOwn(CARD_LABELS, id);
}

export function qaSpeed(value: string | null) {
  const speed = Number(value);
  return Number.isFinite(speed) && speed > 0
    ? Math.min(20, Math.max(0.1, speed))
    : 1;
}
export type ResearchEvent = { at: number; kind: string; text: string };
export const SCREENS = [...CARD_IDS, "waitlist"] as const;
export type ScreenId = (typeof SCREENS)[number];

export function availableScreens(
  ready: readonly CardId[],
  failed = false,
): ScreenId[] {
  return ready.length
    ? [
        ...CARD_IDS.filter(
          (id) =>
            ready.includes(id) ||
            (!failed && (id === "offer" || id === "plan")),
        ),
        "waitlist",
      ]
    : [];
}

export function requestedScreen(phase: string | null): ScreenId | null {
  const id = phase?.replace(/-(loading|reveal)$/, "");
  return id && (id === "waitlist" || isCardId(id)) ? id : null;
}

export function screenForKey(
  screen: ScreenId,
  key: string,
  available: readonly ScreenId[],
): ScreenId | null {
  if (!available.length) return null;
  const index = available.indexOf(screen);
  if (key === "Home") return available[0];
  if (key === "End") return available.at(-1) ?? screen;
  if (key === "ArrowLeft") return available[Math.max(0, index - 1)];
  if (key === "ArrowRight")
    return available[Math.min(available.length - 1, index + 1)];
  return null;
}

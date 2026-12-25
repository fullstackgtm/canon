"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  availableScreens,
  qaSpeed,
  requestedScreen,
  screenForKey,
  type ResearchEvent,
  type CardId,
  type ScreenId,
} from "./research-reveal-state";
export { CARD_LABELS, isCardId, type CardId } from "./research-reveal-state";

type Presentation =
  | { screen: ScreenId; mode: "manual" | "tour" }
  | { screen: "team"; mode: "setup" };

export function useResearchReveal(
  completions: CardId[],
  createdAt: number | undefined,
  failed = false,
  events: ResearchEvent[] = [],
) {
  const available = availableScreens(completions, failed);
  const [presentation, setPresentation] = useState<Presentation | null>(null);
  const selection = presentation?.screen;
  const editingSetup = presentation?.mode === "setup";
  const [reduced, setReduced] = useState(true);
  const [elapsed, setElapsed] = useState(0);
  const focusTitle = useRef(false);
  const screen =
    selection && available.includes(selection)
      ? selection
      : (available[0] ?? "offer");
  const next = available[available.indexOf(screen) + 1];
  const touring = presentation?.mode === "tour" && !failed && Boolean(next);
  const pending = !failed && screen !== "waitlist" && !completions.includes(screen);
  useEffect(() => {
    if (!pending || createdAt === undefined) return;
    const update = () => setElapsed(Math.max(0, Date.now() - createdAt));
    const frame = requestAnimationFrame(update);
    const timer = window.setInterval(update, 1800);
    return () => {
      cancelAnimationFrame(frame);
      clearInterval(timer);
    };
  }, [pending, createdAt]);
  useEffect(() => {
    const media = window.matchMedia("(prefers-reduced-motion: reduce)");
    const change = () => setReduced(media.matches);
    const frame = requestAnimationFrame(change);
    media.addEventListener("change", change);
    return () => {
      cancelAnimationFrame(frame);
      media.removeEventListener("change", change);
    };
  }, []);

  const first = available[0];
  useEffect(() => {
    if (!first || selection) return;
    const params = new URLSearchParams(window.location.search);
    const requested = requestedScreen(params.get("phase"));
    const screen = requested && available.includes(requested) ? requested : first;
    const frame = requestAnimationFrame(() =>
      setPresentation((current) => current ?? { screen, mode: "manual" }),
    );
    return () => cancelAnimationFrame(frame);
  }, [available, first, selection]);
  useEffect(() => {
    if (!selection) return;
    const url = new URL(window.location.href);
    url.searchParams.set(
      "phase",
      selection === "waitlist" ? selection : `${selection}-reveal`,
    );
    url.searchParams.delete("progress");
    url.searchParams.delete("since");
    window.history.replaceState(window.history.state, "", url);
    if (focusTitle.current) {
      focusTitle.current = false;
      document.getElementById("stage-title")?.focus({ preventScroll: true });
    }
  }, [selection]);

  const navigate = useCallback(
    (target: ScreenId) => {
      if (editingSetup) return;
      focusTitle.current = target !== screen;
      setPresentation({ screen: target, mode: "manual" });
    },
    [editingSetup, screen, setPresentation],
  );

  useEffect(() => {
    if (!touring || !next) return;
    const params = new URLSearchParams(window.location.search);
    if (params.get("frozen") === "1") return;
    const timer = window.setTimeout(
      () => {
        setPresentation((current) =>
          current === presentation
            ? { screen: next, mode: next === "waitlist" ? "manual" : "tour" }
            : current,
        );
        if (next === "waitlist") {
          focusTitle.current = Boolean(
            document.activeElement?.closest(".research-actions"),
          );
        }
      },
      (screen === "market" ? 6500 : 5000) / qaSpeed(params.get("speed")),
    );
    return () => clearTimeout(timer);
  }, [touring, screen, next, presentation]);

  function move(key: string) {
    const target = screenForKey(screen, key, available);
    if (target) navigate(target);
  }
  useEffect(() => {
    if (editingSetup) return;
    const onKey = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        event.shiftKey ||
        (event.target instanceof Element &&
          event.target.closest(
            "input,textarea,select,[contenteditable=true],[role=dialog],[role=slider]",
          ))
      )
        return;
      const target = screenForKey(screen, event.key, available);
      if (!target) return;
      event.preventDefault();
      navigate(target);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [available, editingSetup, navigate, screen]);
  return {
    screen,
    available,
    revealed: completions,
    reduced,
    navigate,
    move,
    elapsed,
    events,
    touring,
    toggleTour() {
      if (editingSetup || !first) return;
      setPresentation(touring ? { screen, mode: "manual" } : { screen: first, mode: "tour" });
    },
    pauseTour() {
      setPresentation((current) =>
        current?.mode === "tour"
          ? { screen: current.screen, mode: "manual" }
          : current,
      );
    },
    setup: {
      open: editingSetup,
      onOpenChange(open: boolean) {
        setPresentation({ screen: "team", mode: open ? "setup" : "manual" });
      },
    },
  };
}

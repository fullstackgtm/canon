"use client";

import { createContext, useContext } from "react";
import type { DashboardViewer } from "./viewer-observer";

export const ViewerSnapshot = createContext<DashboardViewer | null>(null);

export function useViewerSnapshot() {
  const viewer = useContext(ViewerSnapshot);
  if (!viewer) throw new Error("useViewerSnapshot requires a classified dashboard viewer");
  return viewer;
}

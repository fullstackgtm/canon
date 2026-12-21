"use client";

import { ErrorScreen, type ErrorScreenProps } from "@/components/error-screen";

/** Everything outside a dashboard page, the dashboard's own navigation included. */
export default function AppError(props: ErrorScreenProps) {
  return <main className="flex min-h-dvh items-center justify-center bg-background text-foreground"><ErrorScreen {...props} /></main>;
}

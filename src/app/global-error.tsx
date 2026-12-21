"use client";

import { ErrorScreen, type ErrorScreenProps } from "@/components/error-screen";
import "./globals.css";

/** The root layout itself failed, so this replaces it. */
export default function GlobalError(props: ErrorScreenProps) {
  return (
    <html lang="en">
      <body><title>Canon</title><main className="flex min-h-dvh items-center justify-center bg-background text-foreground"><ErrorScreen {...props} /></main></body>
    </html>
  );
}

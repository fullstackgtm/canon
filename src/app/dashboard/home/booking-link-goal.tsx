"use client";

import Link from "next/link";
import { CalendarPlus } from "lucide-react";
import { api } from "../../../../convex/_generated/api";
import { useOptionalQuery } from "@/lib/use-optional-query";

/** Home's way to a booking link. Gone once it is on, and where nobody could open it. */
export function BookingLinkGoal() {
  const own = useOptionalQuery(api.bookings.mine, {});
  if (!own || own.link?.on || (own.missing && !own.selfHost)) return null;
  return <Link href="/dashboard/integrations/calendar" className="flex w-full items-center gap-3 py-3 text-left text-sm hover:underline"><CalendarPlus className="size-4" />Let buyers book a time with you<span className="ml-auto text-xs text-muted-foreground">Your calendar</span></Link>;
}

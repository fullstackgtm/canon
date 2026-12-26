"use client";

import { CallSuggestions } from "@/components/crm/call-suggestions";
import { useMailboxReturn } from "@/components/crm/link-mailbox";
import { NotLinked } from "@/components/crm/link-sign-in";
import { IntegrationPage } from "../integration-ui";
import { CalendarControls } from "../calendar-card";
import { BookingLink } from "./booking-link";

export default function CalendarIntegrationPage() {
  const { why } = useMailboxReturn("calendar");
  return (
    <IntegrationPage integration="calendar">
      {why && <div className="mb-6"><NotLinked why={why} calendar /></div>}
      <CallSuggestions className="mb-6" />
      <BookingLink />
      <CalendarControls />
    </IntegrationPage>
  );
}

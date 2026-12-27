"use client";

import { CallSuggestions } from "@/components/crm/call-suggestions";
import { useMailboxReturn } from "@/components/crm/link-mailbox";
import { HostedCalendarNews, NotLinked } from "@/components/crm/link-sign-in";
import { IntegrationPage } from "../integration-ui";
import { CalendarControls } from "../calendar-card";
import { BookingLink } from "./booking-link";
import { MeetingSetup } from "./meeting-setup";

export default function CalendarIntegrationPage() {
  const { why, returned } = useMailboxReturn("calendar");
  return (
    <IntegrationPage integration="calendar">
      {why && <div className="mb-6"><NotLinked why={why} calendar /></div>}
      <HostedCalendarNews returned={returned === "connected"} />
      <CallSuggestions className="mb-6" />
      <MeetingSetup />
      <BookingLink />
      <CalendarControls />
    </IntegrationPage>
  );
}

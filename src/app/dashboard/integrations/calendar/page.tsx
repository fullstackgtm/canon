"use client";

import { CallSuggestions } from "@/components/crm/call-suggestions";
import { IntegrationPage } from "../integration-ui";
import { CalendarControls } from "../calendar-card";
import { BookingLink } from "./booking-link";

export default function CalendarIntegrationPage() {
  return (
    <IntegrationPage integration="calendar">
      <CallSuggestions className="mb-6" />
      <BookingLink />
      <CalendarControls />
    </IntegrationPage>
  );
}

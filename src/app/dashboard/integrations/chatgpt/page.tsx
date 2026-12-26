"use client";

import { IntegrationPage } from "../integration-ui";
import { ConnectPlan } from "@/components/connect-plan";

export default function ChatgptIntegrationPage() {
  return (
    <IntegrationPage integration="chatgpt">
      <ConnectPlan chatgptFirst />
    </IntegrationPage>
  );
}

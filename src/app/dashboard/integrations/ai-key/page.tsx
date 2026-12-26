"use client";

import { IntegrationPage } from "../integration-ui";
import { AiKeyConnect } from "../ai-key-card";

export default function AiKeyIntegrationPage() {
  return <IntegrationPage integration="ai-key"><AiKeyConnect /></IntegrationPage>;
}

"use client";

import { IntegrationPage } from "../integration-ui";
import { ClaudeConnect } from "../claude-card";

export default function ClaudeIntegrationPage() {
  return <IntegrationPage integration="claude"><ClaudeConnect /></IntegrationPage>;
}

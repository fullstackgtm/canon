/** The argument object on one action line, including the MCP risk tag. */
export function actionArgumentText(description: string, action: string): string {
  const escaped = action.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return description.match(new RegExp(`^- ${escaped}(?: \\[(?:read|write|dangerous)\\])?: \\{([^}]*)\\}`, "m"))?.[1] ?? "";
}

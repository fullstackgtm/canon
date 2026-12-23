const words = (key: string) => key.replace(/^canon_/, "").replaceAll("_", " ").replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase();

export function actionLabel(key: string) {
  if (key === "canon_call") return "Record methods (can only tighten linked rules)";
  if (key === "canon_call.account_merge") return "Merge accounts";
  if (key === "canon_call.contact_merge") return "Merge contacts";
  if (key === "canon_call.deal_replace_line_items") return "Replace deal line items";
  if (key === "canon_delete_record") return "Archive or restore a record";
  if (key === "canon_records.archive") return "Archive or restore records";
  if (key === "canon_automations.save") return "Save and publish a live automation";
  if (key === "canon_call.manual_rule") return "Run a manual rule";
  const label = words(key.replace(/^canon_call\./, "").replace(".", " · "));
  return label.charAt(0).toUpperCase() + label.slice(1);
}

function display(value: unknown): string {
  if (Array.isArray(value)) return `${value.length} items (${value.slice(0, 3).map(display).join(", ")}${value.length > 3 ? ", …" : ""})`;
  const text = JSON.stringify(value) ?? "—";
  return text.length > 140 ? text.slice(0, 140) + "… (see details)" : text;
}

export function ApprovalReview({ call }: { call: { tool: string; action?: string; args: Record<string, unknown> } }) {
  const { tool, action, args } = call;
  const key = action ? `${tool}.${action}` : tool;
  const label = tool === "canon_delete_record" ? args.restore === true ? "Restore record" : "Archive record"
    : key === "canon_records.archive" ? "Archive records" : key === "canon_records.restore" ? "Restore records" : actionLabel(key);
  const fields = Object.entries(args).filter(([name]) => !["args", "action", "idempotencyKey"].includes(name));
  if (args.args && typeof args.args === "object") fields.push(...Object.entries(args.args));
  const target = (name: string) => /^(object|id|ids|key|module|slug)$|Ids?$/.test(name);
  const describe = (items: typeof fields) => items.map(([name, value]) => `${words(name)} ${display(value)}`).join(" · ");
  const changes = fields.filter(([name]) => !target(name));
  const impact = (() => {
    switch (key) {
      case "canon_delete_record": return args.restore === true ? "Return this record to active lists and search." : "Remove this record from active lists and search. It can be restored.";
      case "canon_call.account_merge":
      case "canon_call.contact_merge": return `Keep ${display(args.id)} and remove the duplicates listed as loser ids.`;
      case "canon_call.deal_replace_line_items": return "Archive every existing line omitted from the replacement list.";
      case "canon_records.archive": return "Remove these records from active lists and search.";
      case "canon_records.restore": return "Return these records to active lists and search.";
      case "canon_automations.publish":
      case "canon_automations.save": return "Make this rule live so it can run automatically.";
    }
  })();
  return <div className="space-y-1 break-words text-xs">
    <p className="font-medium">{label}</p>
    <p>Target · {describe(fields.filter(([name]) => target(name))) || words(tool)}</p>
    {impact && <p>{impact}</p>}
    {changes.length > 0 && <p>{describe(changes.slice(0, 5))}{changes.length > 5 && " More fields in details."}</p>}
    <details open={changes.length > 5 || fields.some(([, value]) =>
      (Array.isArray(value) && value.length > 3) || (JSON.stringify(value)?.length ?? 0) > 140)}>
      <summary className="cursor-pointer text-muted-foreground">Full request · {key}</summary>
      <pre className="max-h-60 overflow-auto whitespace-pre-wrap break-all bg-muted p-2 font-mono text-[11px]">{JSON.stringify(args, null, 2)}</pre>
    </details>
  </div>;
}

export const MAX_BODY_BYTES = 750_000;
export const MAX_OPERATIONS = 2_000;

export function safeString(value: unknown, max = 10_000): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= max && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value);
}

export function boundedValue(value: unknown, depth = 0): boolean {
  if (depth > 8) return false;
  if (value === null || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (typeof value === "string") return value.length <= 50_000;
  if (Array.isArray(value)) return value.length <= 2_000 && value.every((item) => boundedValue(item, depth + 1));
  if (!value || typeof value !== "object") return false;
  const entries = Object.entries(value as Record<string, unknown>);
  return entries.length <= 500 && entries.every(([key, item]) =>
    key.length <= 200 && !key.startsWith("$") && /^[\x20-\x7e]+$/.test(key) && boundedValue(item, depth + 1));
}

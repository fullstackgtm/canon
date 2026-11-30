/** Leave headroom for the next document and for other reads in the transaction. */
export function readBudget(rows: number, bytes: number) {
  const encoder = new TextEncoder();
  return (row: unknown): boolean => {
    if (rows <= 0 || bytes <= 0) return false;
    rows--;
    const json = JSON.stringify(row, (_, value) => {
      if (typeof value === "bigint") return value.toString();
      if (Object.prototype.toString.call(value) === "[object ArrayBuffer]") bytes -= (value as ArrayBuffer).byteLength;
      return value;
    });
    bytes -= encoder.encode(json).length;
    return bytes >= 0;
  };
}

export async function readBounded<T>(query: AsyncIterable<T>, rows: number, bytes: number) {
  const accept = readBudget(rows, bytes);
  const result: T[] = [];
  for await (const row of query) {
    if (!accept(row)) break;
    result.push(row);
    if (result.length === rows) break;
  }
  return result;
}

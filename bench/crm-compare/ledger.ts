import { createServer } from "node:http";
import { deal, stages } from "./generate.ts";
import {
  plainObjectDef,
  resolveObjectDef,
  STANDARD_OBJECTS,
  associationObjectDef,
} from "../../services/record-service/src/core/objects/registry.ts";

export async function ledger(n: number, token: string, seed: number) {
  const shards: unknown[][] = Array.from({ length: 16 }, () => []);
  for (let i = 0; i < Math.floor(n / 4); i++) {
    const { id, ...values } = deal(i, seed);
    let h = 0x811c9dc5;
    for (const c of id) {
      h ^= c.charCodeAt(0);
      h = Math.imul(h, 0x01000193);
    }
    const shard = (h >>> 0) % 16;
    shards[shard].push({
      streamId: id,
      version: 1,
      observedAt: values.createdAt,
      object: "deal",
      shard,
      seq: shards[shard].length + 1,
      body: {
        kind: "assert",
        status: "accepted",
        assertions: Object.entries(values).map(([fieldId, value]) => ({
          fieldId,
          value,
        })),
      },
      source: { kind: "user", ref: "user:bench" },
      actor: { kind: "user", id: "bench" },
    });
  }
  const heads = Object.fromEntries(shards.map((s, i) => [i, s.length]));
  const defs = Object.values(STANDARD_OBJECTS)
    .map((o) =>
      plainObjectDef(
        resolveObjectDef(
          o,
          o.apiName === "deal"
            ? {
                registryVersion: 1,
                customFields: [],
                picklistOptions: {
                  stage: stages.map((value) => ({
                    value,
                    label: value,
                    active: true,
                  })),
                },
              }
            : undefined,
        ),
      ),
    )
    .concat(plainObjectDef(associationObjectDef()));
  const server = createServer((req, res) => {
    const u = new URL(req.url!, "http://localhost");
    res.setHeader("content-type", "application/json");
    if (req.headers.authorization !== `Bearer ${token}`) {
      res.writeHead(401);
      res.end("{}");
      return;
    }
    if (u.pathname === "/ledger/heads")
      res.end(JSON.stringify({ heads, defs }));
    else if (u.pathname === "/ledger/tail") {
      const s = Number(u.searchParams.get("shard")),
        after = Number(u.searchParams.get("after")),
        limit = Number(u.searchParams.get("limit"));
      res.end(
        JSON.stringify({
          entries: shards[s].slice(after, after + limit),
          head: shards[s].length,
        }),
      );
    } else {
      res.writeHead(404);
      res.end("{}");
    }
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return {
    url: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

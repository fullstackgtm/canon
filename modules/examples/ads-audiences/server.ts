import type { CallFunctions } from "../../kernel/calls.ts";
import { exportRows, PLATFORMS } from "./export.ts";

export const calls: CallFunctions = {
  audiences(_ctx, reads) {
    return { value: { audiences: (reads.audiences as Array<Record<string, unknown>>).map((d) => ({ key: d.id, name: d.name })) } };
  },
  async counts(ctx, reads) {
    const people = reads.people as Array<Record<string, unknown>>;
    const rows = [];
    for (const platform of PLATFORMS) {
      const result = await exportRows(people, platform, ctx.args.personal === true);
      rows.push({ platform, people: people.length, usable: result.usable, skipped: result.skipped });
    }
    return { value: { rows } };
  },
  ...Object.fromEntries(PLATFORMS.map((platform) => [platform, async (ctx, reads) => {
    const result = await exportRows(reads.people as Array<Record<string, unknown>>, platform, ctx.args.personal === true);
    return { value: result };
  }] satisfies [string, CallFunctions[string]])),
};

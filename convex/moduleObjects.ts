/**
 * Module records as Canon objects, for canon_describe_object, canon_list_records, canon_get_record and canon_call
 * (docs/module-objects.md, MO2). Apart from objects.ts, whose answers type Canon's own record pages. Each function
 * opens the module's scope as the caller, and lib/objects/moduleObjects.ts maps the names.
 */
import { v, type Infer } from "convex/values";
import { action, internalMutation, query } from "./_generated/server";
import { internal } from "./_generated/api";
import { rehearsalCtx, rehearseArg } from "./lib/rehearsal";
import { moduleScope } from "./lib/modules/scope";
import { admitRecords, admitV, scopeOrRefuse, written } from "./modules";
import { callModuleMethod, describeModuleObject, listModuleRecords, readModuleRecord, requireModuleObject, type ModuleMethodResult } from "./lib/objects/moduleObjects";

/** The object's fields as a JSON schema and its methods; null when its module isn't on for the caller, as for any unknown object. */
export const describe = query({
  args: { object: v.string() },
  handler: async (ctx, a) => {
    const scope = await moduleScope(ctx, requireModuleObject(a.object).module);
    return scope && describeModuleObject(scope, a.object);
  },
});

/** One page of the records the caller reads. A page can hold fewer than `limit`, or none, while `nextCursor` goes on. */
export const list = query({
  args: { object: v.string(), parent: v.optional(v.string()), cursor: v.optional(v.string()), limit: v.optional(v.number()) },
  handler: async (ctx, { object, ...at }) => listModuleRecords(await scopeOrRefuse(ctx, requireModuleObject(object).module), object, at),
});

export const read = query({
  args: { object: v.string(), id: v.string() },
  handler: async (ctx, a) => readModuleRecord(await scopeOrRefuse(ctx, requireModuleObject(a.object).module), a.object, a.id),
});

const callArgs = {
  object: v.string(), id: v.optional(v.string()), method: v.string(), args: v.optional(v.record(v.string(), v.any())),
  expectedVersion: v.optional(v.number()), reason: v.optional(v.string()),
};
const callFields = v.object(callArgs);

/** Run a method, admitting the company and person refs an op names as modules.writeOp does. */
export const call = action({
  args: { ...callArgs, ...rehearseArg },
  handler: (real, { rehearse, ...a }: Infer<typeof callFields> & { rehearse?: boolean }): Promise<ModuleMethodResult> => {
    const ctx = rehearse ? rehearsalCtx(real) : real;
    return a.method.startsWith("op:") ? admitRecords(ctx, (admit) => ctx.runMutation(internal.moduleObjects.apply, { ...a, admit })) : ctx.runMutation(internal.moduleObjects.apply, a);
  },
});

export const apply = internalMutation({
  args: { ...callArgs, admit: admitV },
  handler: async (ctx, { admit, ...a }): Promise<ModuleMethodResult> => {
    const scope = await scopeOrRefuse(ctx, requireModuleObject(a.object).module, undefined, undefined, undefined, admit);
    return written(scope, callModuleMethod(scope, a));
  },
});

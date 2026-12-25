/**
 * What a deal's values become when one the workspace already had takes on the CRM deal that is the same one, and when
 * that is undone (docs/crm-later.md, convex/dealTwins.ts).
 *
 * Joined, the deal reads as if its CRM had synced it all along: the CRM's values win over a spreadsheet's, a value a
 * person set stays theirs (personHold.ts) with what the CRM says kept beside it, and a value the CRM leaves empty takes
 * nothing away. What a person typed while adding the deal by hand is where the deal started, like a file's row, so the
 * CRM is followed there; only what they changed later is theirs to hold.
 *
 * Undone, each deal has the values it had, except that work done since stays: a person's later edit on the deal they
 * edited, and what the CRM said since on its own.
 *
 * Pure: no database access.
 */
import { effectiveTime, sameValue, type FactValue } from "./policy.ts";
import { claimValues, groupFields, groupOf, heldField, isPersonFact, winningFact, type CrmProvider, type FieldClaim } from "./personHold.ts";
import { MAX_OBSERVED_PER_FIELD, type Fact, type FieldFold, type FoldState, type Observation, type RevertedField } from "../objects/fold.ts";
import type { ResolvedObjectDef } from "../objects/registry.ts";

type Def = Pick<ResolvedObjectDef, "byFieldId">;
type Fields = FoldState["fields"];
/** The CRM record joined, as its values name it. */
export type CrmRef = { provider: CrmProvider; ref: string };
/** What the CRM says about fields a person holds, by group (personHold.ts FIELD_GROUPS). */
export type Says = Record<string, Record<string, FactValue>>;
/** A field the join changed: its fold before and after. What an undo needs. */
export type JoinedField = { fieldId: string; before: FieldFold | null; after: FieldFold };

const EMPTY: FieldFold = { candidates: [], pending: [], observed: [] };
const id = (fieldId: string) => fieldId as RevertedField["fieldId"];
const newer = (a: Fact, b: Fact) => effectiveTime(a) - effectiveTime(b) || a.observedAt - b.observedAt;
const filled = (v: unknown) => v !== null && v !== undefined && v !== "";
const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

const personFact = (fold: FieldFold | undefined): Fact | null => {
  const w = winningFact(fold?.candidates ?? []);
  return w && isPersonFact(w) ? w : null;
};

/** One fact per kind of source, the newest, as a fold keeps them (fold.ts accept). */
function newestPerKind(...lists: ReadonlyArray<readonly Fact[]>): Fact[] {
  const by = new Map<string, Fact>();
  for (const f of lists.flat()) {
    const kept = by.get(f.sourceKind);
    if (!kept || newer(f, kept) > 0) by.set(f.sourceKind, f);
  }
  return [...by.values()].sort((a, b) => b.observedAt - a.observedAt);
}

/** `said` after `kept`, one per source record. What a CRM said last is what tells its next sync apart from news. */
function observedOf(kept: readonly Observation[], said: readonly Observation[]): Observation[] {
  const rest = kept.filter((o) => !said.some((s) => s.sourceKind === o.sourceKind && s.sourceRef === o.sourceRef));
  return [...rest.slice(-Math.max(0, 2 * MAX_OBSERVED_PER_FIELD - said.length)), ...said];
}

/** What the CRM record says each field is: what it says of one a person holds, else what it last wrote. */
export function crmSays(fields: Fields, claims: readonly FieldClaim[], crm: CrmRef): Map<string, FactValue> {
  const out = new Map<string, FactValue>();
  for (const [fieldId, fold] of Object.entries(fields)) {
    const seen = fold.observed.find((o) => o.sourceKind === crm.provider && o.sourceRef === crm.ref);
    const fact = seen ?? fold.candidates.find((c) => c.sourceKind === crm.provider && c.sourceRef === crm.ref);
    if (fact) out.set(fieldId, fact.value as FactValue);
  }
  for (const c of claims) if (c.ref === crm.ref) for (const [f, value] of Object.entries(claimValues(c))) out.set(f, value);
  return out;
}

/** The fold with what a person typed when they added the deal graded as a file's row. */
function asStarted(fold: FieldFold | undefined): FieldFold | undefined {
  return fold && { ...fold, candidates: newestPerKind(fold.candidates.map((c) => (isPersonFact(c) ? { ...c, sourceKind: "import" as const, sourceRef: `import:added:${c.sourceRef}` } : c))) };
}

/** What a group a person holds disagrees with the CRM on, or null. */
function disagreement(fields: readonly string[], says: ReadonlyMap<string, FactValue>, shown: (f: string) => FactValue): Record<string, FactValue> | null {
  const said = fields.filter((f) => says.has(f)).map((f) => [f, says.get(f)!] as const);
  return said.some(([f, value]) => !sameValue(value, shown(f))) ? Object.fromEntries(said) : null;
}

/** The fields the join changes on the deal that stays (`own`), and what the CRM says of those a person holds. */
export function joinFields(def: Def, own: Pick<FoldState, "fields" | "createdAt">, twin: Pick<FoldState, "fields">, claims: readonly FieldClaim[], crm: CrmRef): { fields: JoinedField[]; says: Says } {
  const says = crmSays(twin.fields, claims, crm);
  const fields: JoinedField[] = [];
  const standing: Says = {};
  const change = (fieldId: string, after: FieldFold) => {
    const before = own.fields[fieldId] ?? null;
    if (!same(before, after)) fields.push({ fieldId, before, after });
  };
  const ids = new Set([...Object.keys(own.fields), ...Object.keys(twin.fields)]);
  for (const group of new Set([...ids].map((f) => groupOf("deal", f)))) {
    const members = groupFields("deal", group).filter((f) => ids.has(f));
    const covered = members.some((f) => heldField("deal", f, def as ResolvedObjectDef));
    const people = members.flatMap((f) => (own.fields[f]?.candidates ?? []).filter(isPersonFact));
    // Nobody touched the group since the deal was typed in: its values are where the deal started.
    const started = covered && people.length > 0 && people.every((c) => c.observedAt <= own.createdAt);
    const ours = (f: string) => (started ? asStarted(own.fields[f]) : own.fields[f]);
    const latest = (of: (f: string) => FieldFold | undefined) => Math.max(...members.flatMap((f) => { const p = personFact(of(f)); return p ? [effectiveTime(p)] : []; }), -Infinity);
    const [mine, theirs] = covered ? [latest(ours), latest((f) => twin.fields[f])] : [-Infinity, -Infinity];

    if (mine > -Infinity && mine >= theirs) {
      const told = disagreement(members, says, (f) => (winningFact(own.fields[f]?.candidates ?? [])?.value ?? null) as FactValue);
      if (told) standing[group] = told;
      continue;
    }
    const held = theirs > -Infinity;
    // A CRM that has no amount says nothing about a deal's money, its currency included: the group stays as it is here.
    const lead = members.includes(group) ? group : members[0];
    const silent = !held && says.has(lead) && !filled(says.get(lead)) && filled(winningFact(ours(lead)?.candidates ?? [])?.value);
    for (const f of members) {
      const [a, b] = [ours(f) ?? EMPTY, twin.fields[f]];
      if (!b) { change(f, a); continue; }
      const keeps = silent || (!held && filled(winningFact(a.candidates)?.value) && !filled(winningFact(b.candidates)?.value));
      // Past here nobody's edit stands on this deal, or a later one on the CRM's does: one already replaced must not
      // win again over a value the CRM dated earlier. Nor may one an automation or an email wrote here, which nobody holds.
      const without = (c: Fact) => !covered || !isPersonFact(c);
      const ownWithout = (c: Fact) => !covered || c.sourceKind !== "user";
      change(f, {
        candidates: keeps ? a.candidates : newestPerKind(held ? b.candidates : b.candidates.filter(without), a.candidates.filter(ownWithout)),
        pending: a.pending,
        observed: observedOf(a.observed, b.observed.filter((o) => held || o.sourceKind === crm.provider)),
      });
    }
    if (held) {
      const told = disagreement(members, says, (f) => (winningFact(newestPerKind(twin.fields[f]?.candidates ?? [], (own.fields[f]?.candidates ?? []).filter((c) => c.sourceKind !== "user")))?.value ?? null) as FactValue);
      if (told) standing[group] = told;
    }
  }
  return { fields, says: standing };
}

/** An accepted empty value, for a field that had none: the row follows a field its history resolved (dealLedger.ts dealRowPatch). */
const cleared = (fieldId: string, streamId: string, undoId: string): FieldFold => ({
  candidates: [{ factId: `${streamId}@unmerge:${undoId}#${fieldId}`, fieldId: id(fieldId), value: null, sourceKind: "import", sourceRef: `import:unmerge:${undoId}`, observedAt: 0, confidence: 1 }],
  pending: [], observed: [],
});

/**
 * Take the CRM's deal back out. `own`: the fields to put back on the deal that stays; `kept`: those that keep something
 * written since. `twin`: the CRM deal's fields, with what its CRM said while they were one; `says`: what it said of
 * the ones a person holds there.
 */
export function splitFields(
  def: Def, now: Pick<FoldState, "fields" | "streamId">, joined: readonly JoinedField[], twin: Pick<FoldState, "fields" | "streamId">, claims: readonly FieldClaim[], crm: CrmRef, undoId: string,
): { own: RevertedField[]; twin: RevertedField[]; says: Says; kept: string[] } {
  const own: RevertedField[] = [];
  const kept: string[] = [];
  const was = new Map(joined.map((f) => [f.fieldId, f]));
  for (const fieldId of new Set([...Object.keys(now.fields), ...was.keys()])) {
    const current = now.fields[fieldId] ?? EMPTY;
    const j = was.get(fieldId);
    // Written since: neither the CRM's nor what the join put there.
    const since = current.candidates.filter((c) => c.sourceKind !== crm.provider && j && !j.after.candidates.some((x) => x.factId === c.factId && same(x.value, c.value)));
    const candidates = j
      ? [...since, ...(j.before?.candidates ?? []).filter((c) => !since.some((x) => x.sourceKind === c.sourceKind))].sort((a, b) => b.observedAt - a.observedAt)
      : current.candidates.filter((c) => c.sourceKind !== crm.provider);
    if (since.length) kept.push(def.byFieldId.get(id(fieldId))?.apiName ?? fieldId);
    const fold: FieldFold = { candidates, pending: current.pending, observed: current.observed.filter((o) => o.sourceKind !== crm.provider) };
    if (!candidates.length && !current.candidates.length) continue;
    const back = candidates.length ? fold : { ...cleared(fieldId, now.streamId, undoId), pending: fold.pending, observed: fold.observed };
    if (!same(back, current)) own.push({ fieldId: id(fieldId), fold: back });
  }

  const after = crmSays(now.fields, claims, crm);
  const before = crmSays(twin.fields, [], crm);
  const theirs: RevertedField[] = [];
  const says: Says = {};
  for (const [fieldId, value] of after) {
    if (before.has(fieldId) && sameValue(before.get(fieldId)!, value)) continue;
    const group = groupOf("deal", fieldId);
    if (groupFields("deal", group).some((f) => personFact(twin.fields[f]))) {
      (says[group] ??= {})[fieldId] = value;
      continue;
    }
    const fold = twin.fields[fieldId] ?? EMPTY;
    const latest = now.fields[fieldId]?.candidates.find((c) => c.sourceKind === crm.provider && sameValue(c.value as FactValue, value));
    const last = fold.candidates.find((c) => c.sourceKind === crm.provider);
    const at = Math.max(...claims.filter((c) => c.ref === crm.ref && c.field === group).map((c) => c.seenAt), ...(last ? [effectiveTime(last)] : []), 0);
    const fact: Fact = latest ?? { factId: `${twin.streamId}@unmerge:${undoId}#${fieldId}`, fieldId: id(fieldId), value, sourceKind: crm.provider, sourceRef: crm.ref, observedAt: at, confidence: 1 };
    theirs.push({ fieldId: id(fieldId), fold: {
      candidates: [fact, ...fold.candidates.filter((c) => c.sourceKind !== crm.provider)], pending: fold.pending,
      observed: observedOf(fold.observed, [{ sourceKind: crm.provider, sourceRef: crm.ref, value }]),
    } });
  }
  return { own, twin: theirs, says, kept };
}

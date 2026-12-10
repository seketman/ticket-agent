/**
 * Work item types and state roles, tracker-neutral. The agent knows three
 * state roles: `new` (not started, read when polling), `active` (written at
 * Gate 1 APPROVE) and `resolved` (written at completion). Config names the
 * tracker's state for each role, by default (`workItems.states`) and per type
 * (`workItems.types`); `workItems.includeTypes` limits the types ingested.
 * `workItems.stateFields` (and per type) names fields written in the same
 * update as a role's state, their values given by tokens.
 * Adapters map the roles to their tracker's queries and writes; nothing here
 * knows a tracker.
 */
import type { Config, StateFieldToken, StateFields, WorkItemStates, WrittenStateRole } from '../config/schema.js';

type TypesConfig = Pick<Config['workItems'], 'states' | 'types'>;
type FieldsConfig = Pick<Config['workItems'], 'stateFields' | 'types'>;

/** The state names of each role, with `new` always a list. */
export interface RoleStates {
  new: string[];
  active: string;
  resolved: string;
}

function roleStates(states: WorkItemStates): RoleStates {
  return { new: typeof states.new === 'string' ? [states.new] : [...states.new], active: states.active, resolved: states.resolved };
}

function sameType(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

/** The default states: those of every type without its own. */
export function defaultStates(cfg: TypesConfig): RoleStates {
  return roleStates(cfg.states);
}

/** The types with their own states, as configured (names as written). */
export function typeStateOverrides(cfg: TypesConfig): Array<{ type: string; states: RoleStates }> {
  return Object.entries(cfg.types).flatMap(([type, t]) => (t.states ? [{ type, states: roleStates(t.states) }] : []));
}

/** The states for a work item of `type`: its own (type names compared case-insensitively), else the defaults. */
export function statesFor(cfg: TypesConfig, type: string): RoleStates {
  const own = typeStateOverrides(cfg).find((o) => sameType(o.type, type));
  return own ? own.states : defaultStates(cfg);
}

/** True when work items of `type` are ingested: every type when `includeTypes` is unset. */
export function isIncludedType(cfg: { includeTypes?: readonly string[] }, type: string): boolean {
  return !cfg.includeTypes || cfg.includeTypes.some((t) => sameType(t, type));
}

/** The configured fields of `role` for `type`: the defaults, then the type's own over them (field names compared case-insensitively). */
export function stateFieldsFor(cfg: FieldsConfig, type: string, role: WrittenStateRole): Array<{ name: string; token: StateFieldToken }> {
  const own = Object.entries(cfg.types).find(([t]) => sameType(t, type))?.[1].stateFields;
  const merged = new Map<string, { name: string; token: StateFieldToken }>();
  for (const level of [cfg.stateFields, own] as Array<StateFields>) {
    for (const [name, token] of Object.entries(level?.[role] ?? {})) merged.set(name.toLowerCase(), { name, token: token as StateFieldToken });
  }
  return [...merged.values()];
}

/**
 * The fields to write with `role`'s state for `type`, tokens resolved from
 * `values`: field name → value. Empty when none is configured. A token
 * without a value is a programming error.
 */
export function fieldsFor(cfg: FieldsConfig, type: string, role: WrittenStateRole, values: Partial<Record<StateFieldToken, string>>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const { name, token } of stateFieldsFor(cfg, type, role)) {
    const value = values[token];
    if (value === undefined) throw new Error(`No value for ${token} at the ${role} state write`);
    out[name] = value;
  }
  return out;
}

/** What each token stands for, for the gate emails. */
export const STATE_FIELD_TOKEN_TEXT: Record<StateFieldToken, string> = { '{approvalDate}': 'the approval date', '{mergeDate}': 'the merge date' };

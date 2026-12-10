/**
 * Work item types and state roles, tracker-neutral. The agent knows three
 * state roles: `new` (not started, read when polling), `active` (written at
 * Gate 1 APPROVE) and `resolved` (written at completion). Config names the
 * tracker's state for each role, by default (`workItems.states`) and per type
 * (`workItems.types`); `workItems.includeTypes` limits the types ingested.
 * Adapters map the roles to their tracker's queries and writes; nothing here
 * knows a tracker.
 */
import type { Config, WorkItemStates } from '../config/schema.js';

type TypesConfig = Pick<Config['workItems'], 'states' | 'types'>;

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

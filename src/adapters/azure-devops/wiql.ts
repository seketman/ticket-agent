import type { Config } from '../../config/schema.js';
import { defaultStates, typeStateOverrides } from '../../core/workItemTypes.js';

type WorkItemsConfig = Pick<Config['workItems'], 'query' | 'states' | 'types' | 'includeTypes'>;

/** Escapes a value for a single-quoted WIQL string literal. */
export function wiqlString(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

/** Conditions for each named query. Owner and project filters are added separately, always. */
function namedQueryConditions(cfg: WorkItemsConfig): string[] {
  switch (cfg.query) {
    case 'assigned-and-new':
      return [newStateCondition(cfg)];
    default: {
      const unknown: never = cfg.query;
      throw new Error(`Unknown work-item query "${String(unknown)}"`);
    }
  }
}

/** `= 'x'` for one value, `IN ('x', 'y')` for several. */
function oneOf(field: string, values: string[]): string {
  return values.length === 1 ? `${field} = ${wiqlString(values[0]!)}` : `${field} IN (${values.map(wiqlString).join(', ')})`;
}

/**
 * The "new" role as a condition. Without per-type states it is the default
 * new state alone; with them, each overridden type matches its own new states
 * and every other type the default ones.
 */
function newStateCondition(cfg: WorkItemsConfig): string {
  const byDefault = oneOf('[System.State]', defaultStates(cfg).new);
  const overrides = typeStateOverrides(cfg);
  if (overrides.length === 0) return byDefault;
  const others = `(${byDefault} AND [System.WorkItemType] NOT IN (${overrides.map((o) => wiqlString(o.type)).join(', ')}))`;
  const own = overrides.map((o) => `([System.WorkItemType] = ${wiqlString(o.type)} AND ${oneOf('[System.State]', o.states.new)})`);
  return `(${[others, ...own].join(' OR ')})`;
}

/**
 * Builds the WIQL for the configured named query. The owner filter is always
 * the first top-level AND term, whatever `workItems.query` says, and the
 * named-query conditions are built by code from validated config, never taken
 * as raw WIQL.
 */
export function buildAssignedWiql(cfg: WorkItemsConfig, ownerEmail: string, project: string): string {
  const conditions = [
    `[System.AssignedTo] = ${wiqlString(ownerEmail)}`,
    `[System.TeamProject] = ${wiqlString(project)}`,
    ...(cfg.includeTypes ? [oneOf('[System.WorkItemType]', cfg.includeTypes)] : []),
    ...namedQueryConditions(cfg),
  ];
  // Newest first, so the per-poll cap never starves new assignments behind a backlog.
  // No baseline or watermark: every matching item counts as new the first time the
  // inbox sees it, including items assigned before the first start (owner decision).
  return `SELECT [System.Id] FROM WorkItems WHERE ${conditions.join(' AND ')} ORDER BY [System.Id] DESC`;
}

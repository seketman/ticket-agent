import type { Config } from '../../config/schema.js';

type WorkItemsConfig = Pick<Config['workItems'], 'query' | 'states'>;

/** Escapes a value for a single-quoted WIQL string literal. */
export function wiqlString(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

/** Conditions for each named query. Owner and project filters are added separately, always. */
function namedQueryConditions(cfg: WorkItemsConfig): string[] {
  switch (cfg.query) {
    case 'assigned-and-new':
      return [`[System.State] = ${wiqlString(cfg.states.new)}`];
    default: {
      const unknown: never = cfg.query;
      throw new Error(`Unknown work-item query "${String(unknown)}"`);
    }
  }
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
    ...namedQueryConditions(cfg),
  ];
  // Newest first, so the per-poll cap never starves new assignments behind a backlog.
  // No baseline or watermark: every matching item counts as new the first time the
  // inbox sees it, including items assigned before the first start (owner decision).
  return `SELECT [System.Id] FROM WorkItems WHERE ${conditions.join(' AND ')} ORDER BY [System.Id] DESC`;
}

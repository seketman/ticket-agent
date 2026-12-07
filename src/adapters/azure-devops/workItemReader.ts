import type { Config } from '../../config/schema.js';
import type { Logger } from '../../logging/logger.js';
import type { Identity, WorkItemReader, WorkItemSummary } from '../../core/ports.js';
import { API_VERSION, type AzureDevOpsHttp } from './http.js';
import { buildAssignedWiql } from './wiql.js';

interface ConnectionData {
  authenticatedUser?: {
    providerDisplayName?: string;
    properties?: { Account?: { $value?: string } };
  };
}

interface WiqlResult {
  workItems?: Array<{ id: number }>;
}

interface IdentityRef {
  uniqueName?: string;
  displayName?: string;
}

interface WorkItemsBatch {
  value?: Array<{
    id: number;
    fields?: Record<string, unknown>;
  } | null>;
}

interface FieldsList {
  value: Array<{ referenceName: string }>;
}

/** Most work items fetched per poll. More than this logs `workitems.capped`; the newest win. */
export const MAX_ITEMS_PER_POLL = 200;

/** Most ids the work-items batch API accepts in one request. */
export const BATCH_LIMIT = 200;

const SUMMARY_FIELDS = [
  'System.Id',
  'System.Title',
  'System.State',
  'System.WorkItemType',
  'System.AssignedTo',
  'System.ChangedDate',
];

const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/**
 * Read-only Azure DevOps adapter. Owner-bound twice over: the WIQL always
 * filters on the owner, and every returned item is checked again against the
 * owner before it leaves the adapter.
 */
export class AzureDevOpsWorkItemReader implements WorkItemReader {
  private readonly projectPath: string;

  constructor(
    private readonly http: AzureDevOpsHttp,
    private readonly cfg: Config['workItems'],
    private readonly ownerEmail: string,
    private readonly logger?: Pick<Logger, 'warn'>,
  ) {
    this.projectPath = '/' + encodeURIComponent(cfg.project);
  }

  async whoAmI(): Promise<Identity> {
    const data = await this.http.request<ConnectionData>('GET', '/_apis/connectionData');
    const uniqueName = data.authenticatedUser?.properties?.Account?.$value;
    if (!uniqueName) throw new Error('connectionData did not include the authenticated user');
    return { uniqueName, displayName: data.authenticatedUser?.providerDisplayName };
  }

  async missingFields(names: string[]): Promise<string[]> {
    const data = await this.http.request<FieldsList>(
      'GET',
      `${this.projectPath}/_apis/wit/fields?api-version=${API_VERSION}`,
    );
    const known = new Set(data.value.map((f) => f.referenceName.toLowerCase()));
    return names.filter((n) => !known.has(n.toLowerCase()));
  }

  /**
   * Every work item assigned to the owner in the "new" state, oldest id first.
   * There is no baseline: the first poll after install returns every New item
   * already assigned to the owner, and all of them are ingested (owner decision).
   */
  async findNewAssignments(): Promise<WorkItemSummary[]> {
    const query = buildAssignedWiql(this.cfg, this.ownerEmail, this.cfg.project);
    // Ask for one more than the cap to tell "exactly at the cap" from "truncated".
    const wiql = await this.http.request<WiqlResult>(
      'POST',
      `${this.projectPath}/_apis/wit/wiql?$top=${MAX_ITEMS_PER_POLL + 1}&api-version=${API_VERSION}`,
      { query },
    );
    // The WIQL sorts newest first, so a truncated result keeps the newest items.
    const all = (wiql.workItems ?? []).map((w) => w.id);
    if (all.length > MAX_ITEMS_PER_POLL) {
      this.logger?.warn('workitems.capped', {
        cap: MAX_ITEMS_PER_POLL,
        note: 'More New items are assigned to the owner than one poll reads; the oldest are left for later polls.',
      });
    }
    const ids = all.slice(0, MAX_ITEMS_PER_POLL);
    if (!ids.length) return [];

    const summaries: WorkItemSummary[] = [];
    for (let i = 0; i < ids.length; i += BATCH_LIMIT) {
      const batch = await this.http.request<WorkItemsBatch>(
        'POST',
        `${this.projectPath}/_apis/wit/workitemsbatch?api-version=${API_VERSION}`,
        { ids: ids.slice(i, i + BATCH_LIMIT), fields: SUMMARY_FIELDS, errorPolicy: 'omit' },
      );
      for (const wi of batch.value ?? []) {
        // errorPolicy 'omit' returns null in place of items that can't be read (deleted, no access).
        if (!wi?.fields) continue;
        const s = toSummary(this.cfg.organizationUrl, this.cfg.project, wi.id, wi.fields);
        if (s.assignedTo !== null && same(s.assignedTo, this.ownerEmail)) summaries.push(s);
      }
    }
    return summaries.sort((a, b) => a.id - b.id);
  }

}

/** A work item's summary from its fields, as the REST API returns them. */
export function toSummary(organizationUrl: string, project: string, id: number, f: Record<string, unknown>): WorkItemSummary {
  const assigned = f['System.AssignedTo'] as IdentityRef | string | undefined;
  const assignedTo = typeof assigned === 'string' ? extractEmail(assigned) : (assigned?.uniqueName ?? null);
  return {
    id,
    title: String(f['System.Title'] ?? ''),
    state: String(f['System.State'] ?? ''),
    type: String(f['System.WorkItemType'] ?? ''),
    assignedTo,
    changedDate: String(f['System.ChangedDate'] ?? ''),
    url: `${organizationUrl.replace(/\/+$/, '')}/${encodeURIComponent(project)}/_workitems/edit/${id}`,
  };
}

/** Older responses return "Display Name <user@domain>" instead of an identity object. */
function extractEmail(value: string): string {
  const m = /<([^<>]+)>\s*$/.exec(value);
  return (m?.[1] ?? value).trim();
}

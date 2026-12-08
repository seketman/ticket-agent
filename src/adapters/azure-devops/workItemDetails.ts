import type { Config } from '../../config/schema.js';
import type { TimeRange, WorkItemDetail, WorkItemDetailReader } from '../../core/ports.js';
import { API_VERSION, type AzureDevOpsHttp } from './http.js';
import { toSummary } from './workItemReader.js';

interface WorkItemResponse {
  id: number;
  fields?: Record<string, unknown>;
  relations?: Array<{ rel?: string; url?: string; attributes?: { name?: string } }>;
}

const PARENT_REL = 'System.LinkTypes.Hierarchy-Reverse';
const ATTACHMENT_REL = 'AttachedFile';
/** Acceptance criteria of the ticket and of its parent story: the smoke test checks them (M3). */
const ACCEPTANCE_CRITERIA = 'Microsoft.VSTS.Common.AcceptanceCriteria';

/**
 * Fields kept in `WorkItemDetail.fields`: the ones the analyze prompt and the
 * planner read. Everything else stays in DevOps, so prompts and logs carry
 * only what is needed.
 */
const DETAIL_FIELDS = [
  'System.AreaPath',
  'System.IterationPath',
  'System.Tags',
  'Microsoft.VSTS.Common.Priority',
  'Microsoft.VSTS.TCM.ReproSteps',
];

/** Full read side of Azure DevOps work items: detail with parent and attachments, and the current range. */
export class AzureDevOpsWorkItemDetailReader implements WorkItemDetailReader {
  private readonly projectPath: string;

  constructor(
    private readonly http: AzureDevOpsHttp,
    private readonly cfg: Config['workItems'],
  ) {
    this.projectPath = '/' + encodeURIComponent(cfg.project);
  }

  async getWorkItem(id: number): Promise<WorkItemDetail> {
    const wi = await this.fetch(id, true);
    const f = wi.fields ?? {};
    const summary = toSummary(this.cfg.organizationUrl, this.cfg.project, wi.id, f);
    const relations = wi.relations ?? [];
    const parentId = relations
      .filter((r) => r.rel === PARENT_REL && r.url)
      .map((r) => Number(/\/workItems\/(\d+)$/i.exec(r.url!)?.[1]))
      .find((n) => Number.isInteger(n) && n > 0);
    let parent: WorkItemDetail['parent'];
    let parentDescription: string | undefined;
    if (parentId !== undefined) {
      const p = await this.fetch(parentId, false);
      const parentCriteria = text(p.fields?.[ACCEPTANCE_CRITERIA]);
      parent = { ...toSummary(this.cfg.organizationUrl, this.cfg.project, p.id, p.fields ?? {}), ...(parentCriteria ? { acceptanceCriteria: parentCriteria } : {}) };
      parentDescription = text(p.fields?.['System.Description']);
    }
    const fields: Record<string, unknown> = {};
    for (const name of DETAIL_FIELDS) if (f[name] !== undefined && f[name] !== null) fields[name] = f[name];
    if (parentDescription) fields['parent.System.Description'] = parentDescription;
    return {
      ...summary,
      description: text(f['System.Description']) ?? '',
      acceptanceCriteria: text(f[ACCEPTANCE_CRITERIA]),
      parent,
      attachments: relations
        .filter((r) => r.rel === ATTACHMENT_REL && r.url)
        .map((r) => ({ name: r.attributes?.name ?? 'attachment', url: r.url! })),
      fields,
    };
  }

  async getRange(id: number): Promise<TimeRange | null> {
    const wi = await this.fetch(id, false);
    const start = wi.fields?.[this.cfg.fields.startDate];
    const finish = wi.fields?.[this.cfg.fields.finishDate];
    if (typeof start !== 'string' || typeof finish !== 'string') return null;
    return { start: new Date(start).toISOString(), finish: new Date(finish).toISOString() };
  }

  private fetch(id: number, withRelations: boolean): Promise<WorkItemResponse> {
    if (!Number.isInteger(id) || id <= 0) throw new Error(`Invalid work item id: ${id}`);
    const expand = withRelations ? '$expand=relations&' : '';
    return this.http.request<WorkItemResponse>('GET', `${this.projectPath}/_apis/wit/workitems/${id}?${expand}api-version=${API_VERSION}`);
  }
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}

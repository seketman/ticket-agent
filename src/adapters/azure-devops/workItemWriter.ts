import type { Config } from '../../config/schema.js';
import type { WorkItemWriter } from '../../core/ports.js';
import { API_VERSION, type AzureDevOpsHttp } from './http.js';

type PatchOp = { op: 'add'; path: string; value: unknown };

const JSON_PATCH = 'application/json-patch+json';

/**
 * Live work-item writes (JSON Patch). Orchestrator-only: the model never
 * holds these permissions. Never constructed in sandbox mode. The caller runs
 * the owner check before every write.
 */
export class AzureDevOpsWorkItemWriter implements WorkItemWriter {
  private readonly projectPath: string;

  constructor(
    private readonly http: AzureDevOpsHttp,
    private readonly cfg: Config['workItems'],
  ) {
    this.projectPath = '/' + encodeURIComponent(cfg.project);
  }

  setState(id: number, state: string): Promise<void> {
    return this.patch(id, [field('System.State', state)]);
  }

  writeEstimate(id: number, hours: number, startDate: string): Promise<void> {
    const f = this.cfg.fields;
    return this.patch(id, [field(f.originalEstimate, hours), field(f.startDate, startDate)]);
  }

  writeFinishDate(id: number, finishDate: string): Promise<void> {
    return this.patch(id, [field(this.cfg.fields.finishDate, finishDate)]);
  }

  logCompletedWork(id: number, hours: number): Promise<void> {
    const f = this.cfg.fields;
    // The Finish Date is its own write (writeFinishDate): a ticket completed before M4 already has one.
    return this.patch(id, [field(f.completedWork, hours), field(f.remainingWork, 0)]);
  }

  async addComment(id: number, markdown: string): Promise<void> {
    checkId(id);
    await this.http.request(
      'POST',
      `${this.projectPath}/_apis/wit/workItems/${id}/comments?format=markdown&api-version=${API_VERSION}-preview.4`,
      { text: markdown },
    );
  }

  private async patch(id: number, ops: PatchOp[]): Promise<void> {
    checkId(id);
    await this.http.request('PATCH', `${this.projectPath}/_apis/wit/workitems/${id}?api-version=${API_VERSION}`, ops, JSON_PATCH);
  }
}

function field(name: string, value: unknown): PatchOp {
  return { op: 'add', path: `/fields/${name}`, value };
}

function checkId(id: number): void {
  if (!Number.isInteger(id) || id <= 0) throw new Error(`Invalid work item id: ${id}`);
}

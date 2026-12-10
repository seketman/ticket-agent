import type { Config } from '../../config/schema.js';
import type { UploadedAttachment, WorkItemWriter } from '../../core/ports.js';
import { API_VERSION, AzureDevOpsHttpError, type AzureDevOpsHttp } from './http.js';

type PatchOp = { op: 'add'; path: string; value: unknown };

/** The work item comments API is still a preview in 7.1. */
const COMMENTS_API_VERSION = `${API_VERSION}-preview.4`;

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

  /** One JSON Patch: the state and its fields together, since the tracker checks its rules on that update. */
  setState(id: number, state: string, fields: Readonly<Record<string, string>> = {}): Promise<void> {
    return this.patch(id, [field('System.State', state), ...Object.entries(fields).map(([name, value]) => field(name, value))]);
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
      `${this.projectPath}/_apis/wit/workItems/${id}/comments?format=markdown&api-version=${COMMENTS_API_VERSION}`,
      { text: markdown },
    );
  }

  /** `format=html`: the text is rendered as HTML (images included), not as markdown. */
  async addHtmlComment(id: number, html: string): Promise<void> {
    checkId(id);
    await this.http.request('POST', `${this.projectPath}/_apis/wit/workItems/${id}/comments?format=html&api-version=${COMMENTS_API_VERSION}`, { text: html });
  }

  /** `POST _apis/wit/attachments?fileName=`: the raw bytes; the answer is the attachment reference `{id, url}`. */
  async uploadAttachment(id: number, fileName: string, bytes: Uint8Array): Promise<UploadedAttachment> {
    checkId(id);
    const path = `${this.projectPath}/_apis/wit/attachments?fileName=${encodeURIComponent(fileName)}&api-version=${API_VERSION}`;
    const res = await this.http.request<{ id?: unknown; url?: unknown }>('POST', path, bytes, 'application/octet-stream');
    if (typeof res?.id !== 'string' || typeof res.url !== 'string' || !/^https:\/\//i.test(res.url)) {
      throw new AzureDevOpsHttpError('POST /_apis/wit/attachments: the answer has no attachment id and https URL', 200, 'protocol');
    }
    return { id: res.id, url: res.url };
  }

  /** One JSON Patch adding an `AttachedFile` relation per attachment. */
  addAttachmentRelations(id: number, attachments: ReadonlyArray<{ url: string; comment: string }>): Promise<void> {
    return this.patch(
      id,
      attachments.map((a) => ({ op: 'add', path: '/relations/-', value: { rel: 'AttachedFile', url: a.url, attributes: { comment: a.comment } } })),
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

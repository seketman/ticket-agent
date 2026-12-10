import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AzureDevOpsHttp } from '../src/adapters/azure-devops/http.js';
import { AzureDevOpsWorkItemDetailReader } from '../src/adapters/azure-devops/workItemDetails.js';
import { AzureDevOpsWorkItemWriter } from '../src/adapters/azure-devops/workItemWriter.js';
import { LocalMailbox, localMailboxPaths, writeLocalReply } from '../src/adapters/local/mailbox.js';
import { SandboxWorkItemWriter } from '../src/adapters/sandbox/workItemWriter.js';
import { parseConfig } from '../src/config/load.js';
import { openDatabase } from '../src/storage/db.js';
import { silentLogger, validRawConfig } from './helpers/fixtures.js';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const tempDir = () => {
  const d = mkdtempSync(path.join(tmpdir(), 'ta-m1-'));
  dirs.push(d);
  return d;
};

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function devops(handler: (url: string, init: RequestInit) => Response) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetchFn = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return handler(url, init);
  }) as unknown as typeof fetch;
  const config = parseConfig(validRawConfig());
  return { calls, http: new AzureDevOpsHttp(config.workItems.organizationUrl, 'pat-value-123456', fetchFn), cfg: config.workItems };
}

describe('Azure DevOps detail reader', () => {
  it('reads the item with its parent and attachments, keeping only the needed fields', async () => {
    const { http, cfg, calls } = devops((url) =>
      url.includes('/workitems/42?')
        ? json({
            id: 42,
            fields: {
              'System.Title': 'Fix the grid',
              'System.State': 'New',
              'System.WorkItemType': 'Task',
              'System.AssignedTo': { uniqueName: 'owner@example.com' },
              'System.Description': '<p>desc</p>',
              'Microsoft.VSTS.Common.AcceptanceCriteria': 'ac',
              'System.Tags': 'ui',
              'System.History': 'noise',
            },
            relations: [
              { rel: 'System.LinkTypes.Hierarchy-Reverse', url: 'https://dev.azure.com/example-org/_apis/wit/workItems/40' },
              { rel: 'AttachedFile', url: 'https://dev.azure.com/a/1', attributes: { name: 'mock.png' } },
            ],
          })
        : json({ id: 40, fields: { 'System.Title': 'Story', 'System.WorkItemType': 'User Story', 'System.Description': 'story text', 'Microsoft.VSTS.Common.AcceptanceCriteria': 'story ac' } }),
    );
    const detail = await new AzureDevOpsWorkItemDetailReader(http, cfg).getWorkItem(42);
    expect(calls[0]!.url).toContain('/Example%20Project/_apis/wit/workitems/42?$expand=relations&api-version=7.1');
    expect(detail).toMatchObject({
      id: 42,
      title: 'Fix the grid',
      assignedTo: 'owner@example.com',
      description: '<p>desc</p>',
      acceptanceCriteria: 'ac',
      // M3: the parent story's acceptance criteria come from the same parent request (two calls in all).
      parent: { id: 40, title: 'Story', type: 'User Story', acceptanceCriteria: 'story ac' },
      attachments: [{ name: 'mock.png', url: 'https://dev.azure.com/a/1' }],
    });
    expect(detail.fields).toEqual({ 'System.Tags': 'ui', 'parent.System.Description': 'story text' });
    expect(calls).toHaveLength(2);
  });
});

describe('Azure DevOps live writer', () => {
  it('sends JSON Patch with the configured field names: the estimate and Start Date at approval, the Finish Date alone at completion', async () => {
    const { http, cfg, calls } = devops(() => json({ id: 7 }));
    const writer = new AzureDevOpsWorkItemWriter(http, cfg);
    await writer.setState(7, 'Active');
    await writer.writeEstimate(7, 2.5, 'S');
    await writer.writeFinishDate(7, 'F');
    expect(calls[0]!.init.method).toBe('PATCH');
    expect((calls[0]!.init.headers as Record<string, string>)['Content-Type']).toBe('application/json-patch+json');
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual([{ op: 'add', path: '/fields/System.State', value: 'Active' }]);
    expect(JSON.parse(String(calls[1]!.init.body))).toEqual([
      { op: 'add', path: `/fields/${cfg.fields.originalEstimate}`, value: 2.5 },
      { op: 'add', path: `/fields/${cfg.fields.startDate}`, value: 'S' },
    ]);
    expect(JSON.parse(String(calls[2]!.init.body))).toEqual([{ op: 'add', path: `/fields/${cfg.fields.finishDate}`, value: 'F' }]);
    await expect(writer.setState(0, 'x')).rejects.toThrow(/Invalid work item id/);
  });

  it('a state with fields is ONE patch: the state and every field, since the tracker checks its rules on that update', async () => {
    const { http, cfg, calls } = devops(() => json({ id: 7 }));
    await new AzureDevOpsWorkItemWriter(http, cfg).setState(7, 'Done', { 'Custom.Due': '2026-01-05T10:00:00.000Z', 'Custom.Other': 'x' });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.init.method).toBe('PATCH');
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual([
      { op: 'add', path: '/fields/System.State', value: 'Done' },
      { op: 'add', path: '/fields/Custom.Due', value: '2026-01-05T10:00:00.000Z' },
      { op: 'add', path: '/fields/Custom.Other', value: 'x' },
    ]);
  });
});

describe('Azure DevOps live writer: acceptance test evidence', () => {
  it('uploads raw bytes as an attachment, links them as AttachedFile relations in one patch, and posts an HTML comment', async () => {
    const { http, cfg, calls } = devops((url) =>
      url.includes('/_apis/wit/attachments') ? json({ id: 'att-1', url: 'https://dev.azure.com/example-org/p1/_apis/wit/attachments/att-1' }) : json({ id: 1 }),
    );
    const writer = new AzureDevOpsWorkItemWriter(http, cfg);
    const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
    expect(await writer.uploadAttachment(7, '7-acceptance-1-shot 01.png', bytes)).toEqual({ id: 'att-1', url: 'https://dev.azure.com/example-org/p1/_apis/wit/attachments/att-1' });
    await writer.addAttachmentRelations(7, [{ url: 'https://dev.azure.com/u1', comment: 'T1: a' }, { url: 'https://dev.azure.com/u2', comment: 'b' }]);
    await writer.addHtmlComment(7, '<p>evidence</p>');

    const [upload, relations, comment] = calls;
    expect(upload!.url).toContain('/Example%20Project/_apis/wit/attachments?fileName=7-acceptance-1-shot%2001.png&api-version=7.1');
    expect(upload!.init.method).toBe('POST');
    expect((upload!.init.headers as Record<string, string>)['Content-Type']).toBe('application/octet-stream');
    expect(Buffer.from(upload!.init.body as Uint8Array)).toEqual(bytes);

    expect(relations!.url).toContain('/Example%20Project/_apis/wit/workitems/7?api-version=7.1');
    expect(relations!.init.method).toBe('PATCH');
    expect((relations!.init.headers as Record<string, string>)['Content-Type']).toBe('application/json-patch+json');
    expect(JSON.parse(String(relations!.init.body))).toEqual([
      { op: 'add', path: '/relations/-', value: { rel: 'AttachedFile', url: 'https://dev.azure.com/u1', attributes: { comment: 'T1: a' } } },
      { op: 'add', path: '/relations/-', value: { rel: 'AttachedFile', url: 'https://dev.azure.com/u2', attributes: { comment: 'b' } } },
    ]);

    expect(comment!.url).toContain('/Example%20Project/_apis/wit/workItems/7/comments?format=html&api-version=7.1-preview.4');
    expect(comment!.init.method).toBe('POST');
    expect(JSON.parse(String(comment!.init.body))).toEqual({ text: '<p>evidence</p>' });
  });

  it('refuses an upload answer without an id and an https URL', async () => {
    const { http, cfg } = devops(() => json({ id: 'att-1', url: 'http://elsewhere/x' }));
    await expect(new AzureDevOpsWorkItemWriter(http, cfg).uploadAttachment(7, 'a.png', Buffer.from([1]))).rejects.toThrow(/attachment id and https URL/);
    await expect(new AzureDevOpsWorkItemWriter(http, cfg).uploadAttachment(0, 'a.png', Buffer.from([1]))).rejects.toThrow(/Invalid work item id/);
  });
});

describe('sandbox writer', () => {
  it('records the evidence uploads (name and size, not the bytes), the relations and the HTML comment; the comment is not logged', async () => {
    const db = openDatabase(':memory:');
    const logger = silentLogger();
    const writer = new SandboxWorkItemWriter(db, logger, () => new Date('2026-01-05T10:00:00Z'));
    const up = await writer.uploadAttachment(5, 'shot-01.png', Buffer.alloc(10));
    expect(up.url).toMatch(/^https:\/\/sandbox\.invalid\/_apis\/wit\/attachments\/sandbox-\d+\?fileName=shot-01\.png$/);
    await writer.addAttachmentRelations(5, [{ url: up.url, comment: 'T1' }]);
    await writer.addHtmlComment(5, '<p>secret-ish evidence</p>');
    expect(writer.list('5').map((w) => [w.operation, w.payload])).toEqual([
      ['uploadAttachment', { fileName: 'shot-01.png', size: 10 }],
      ['addAttachmentRelations', { attachments: [{ url: up.url, comment: 'T1' }] }],
      ['addHtmlComment', { html: '<p>secret-ish evidence</p>' }],
    ]);
    expect(JSON.stringify(logger.lines)).not.toContain('secret-ish evidence');
    db.close();
  });

  it('records every write locally and sends nothing', async () => {
    const db = openDatabase(':memory:');
    const logger = silentLogger();
    const writer = new SandboxWorkItemWriter(db, logger, () => new Date('2026-01-05T10:00:00Z'));
    await writer.setState(5, 'Active');
    await writer.writeEstimate(5, 3, 'S');
    await writer.writeFinishDate(5, 'F');
    await writer.addComment(5, 'secret-ish text');
    await writer.setState(5, 'Done', { 'Custom.Due': 'D' });
    expect(writer.list('5').map((w) => [w.operation, w.payload])).toEqual([
      ['setState', { state: 'Active' }],
      ['writeEstimate', { hours: 3, startDate: 'S' }],
      ['writeFinishDate', { finishDate: 'F' }],
      ['addComment', { markdown: 'secret-ish text' }],
      ['setState', { state: 'Done', fields: { 'Custom.Due': 'D' } }],
    ]);
    expect(logger.lines.filter((l) => l.event === 'sandbox.write')).toHaveLength(5);
    expect(JSON.stringify(logger.lines)).not.toContain('secret-ish text');
    db.close();
  });
});

describe('local mailbox', () => {
  it('writes gate emails to the outbox and reads replies written by the reply command', async () => {
    const paths = localMailboxPaths(tempDir());
    const box = new LocalMailbox(paths, 'owner@example.com', silentLogger());
    const sent = await box.sendToOwner({ subject: 'S [tok:n1]', body: '<p>b</p>' });
    expect(sent.internetMessageId).toMatch(/^<.+@ticket-agent\.local>$/);
    expect((await box.whoAmI()).uniqueName).toBe('owner@example.com');

    const reply = writeLocalReply(
      paths,
      { gateMessageId: sent.internetMessageId, conversationId: sent.conversationId, subject: 'S [tok:n1]' },
      'owner@example.com',
      'APPROVE',
      new Date('2099-01-01T00:00:00Z'),
    );
    expect(reply).toMatchObject({ inReplyTo: [sent.internetMessageId], subject: 'RE: S [tok:n1]' });
    expect(await box.listReplies(sent.conversationId, '2026-01-01T00:00:00Z')).toEqual([reply]);
    expect(await box.listReplies('other', '2026-01-01T00:00:00Z')).toEqual([]);
    // An unreadable file is ignored, like unreadable mail.
    writeFileSync(path.join(paths.replies, 'broken.json'), '{', 'utf8');
    expect(await box.listReplies(sent.conversationId, '2026-01-01T00:00:00Z')).toHaveLength(1);
  });

  it('skips reply files with the wrong shape and logs each once', async () => {
    const paths = localMailboxPaths(tempDir());
    const logger = silentLogger();
    const box = new LocalMailbox(paths, 'owner@example.com', logger);
    const sent = await box.sendToOwner({ subject: 'S [tok:n1]', body: '<p>b</p>' });
    writeLocalReply(paths, { gateMessageId: sent.internetMessageId, conversationId: sent.conversationId, subject: 'S [tok:n1]' }, 'owner@example.com', 'APPROVE', new Date('2099-01-01T00:00:00Z'));
    // Right conversation, but inReplyTo is not an array: it would crash rule 1 if it got through.
    writeFileSync(path.join(paths.replies, 'zz-bad.json'), JSON.stringify({ conversationId: sent.conversationId, inReplyTo: 'x', receivedAt: '2099-01-01' }), 'utf8');
    expect(await box.listReplies(sent.conversationId, '2026-01-01T00:00:00Z')).toHaveLength(1);
    await box.listReplies(sent.conversationId, '2026-01-01T00:00:00Z');
    expect(logger.lines.filter((l) => l.event === 'mailbox.local-reply-invalid')).toEqual([
      expect.objectContaining({ data: { file: 'zz-bad.json' } }),
    ]);
  });

  it('escapes the subject in the written HTML', async () => {
    const paths = localMailboxPaths(tempDir());
    const logger = silentLogger();
    await new LocalMailbox(paths, 'owner@example.com', logger).notify('error', '<script>x</script>', '<p>ok</p>');
    const file = (logger.lines.find((l) => l.event === 'mailbox.local-sent')!.data as { file: string }).file;
    expect(readFileSync(file, 'utf8')).toContain('&lt;script&gt;');
  });
});

describe('M1 config', () => {
  it('accepts the local mailbox and defaults the agent command', () => {
    const raw = validRawConfig();
    raw.mailbox = { adapter: 'local', subjectPrefix: '[TA]' };
    delete raw.agent;
    delete raw.workflow.maxAnswerRounds;
    const config = parseConfig(raw);
    expect(config.mailbox.adapter).toBe('local');
    expect(config.agent).toEqual({ command: 'claude', runTimeoutMinutes: 30, implementTimeoutMinutes: 90, smokeTimeoutMinutes: 45, loginWarnDays: 3 });
    expect(config.workflow.maxAnswerRounds).toBe(3);
  });

  it('requires "sandbox": leaving it out never means live mode', () => {
    const raw = validRawConfig();
    delete raw.sandbox;
    expect(() => parseConfig(raw)).toThrow(/sandbox/);
    raw.sandbox = false;
    expect(parseConfig(raw).sandbox).toBe(false);
  });

  it('rejects an unknown top-level key such as a misspelt "sandbx"', () => {
    const raw = validRawConfig();
    delete raw.sandbox;
    raw.sandbx = true;
    expect(() => parseConfig(raw)).toThrow(/sandbx/);
  });

  it('rejects a clone URL that carries credentials', () => {
    const raw = validRawConfig();
    for (const url of ['https://user:tok3n@host.example/repo.git', 'https://tok3n@host.example/repo.git']) {
      raw.codeHost.clone = { url };
      expect(() => parseConfig(raw)).toThrow(/credentials/);
    }
    raw.codeHost.clone = { url: 'https://host.example/org/repo.git' };
    expect(parseConfig(raw).codeHost.clone?.url).toBe('https://host.example/org/repo.git');
  });

  it('refuses a .cmd shim as agent.command', () => {
    const raw = validRawConfig();
    raw.agent = { command: 'C:\\tools\\claude.cmd' };
    expect(() => parseConfig(raw)).toThrow(/needs a shell/);
  });

  it('still accepts a graph mailbox (shape only)', () => {
    const raw = validRawConfig();
    raw.mailbox = { adapter: 'graph', tenantId: '<t>', appId: '<a>', subjectPrefix: '[TA]', auth: { secretRef: 'dpapi:graph' } };
    expect(parseConfig(raw).mailbox.adapter).toBe('graph');
  });

  it('refuses a push remote that is also a protected remote, and placeholder remotes', () => {
    const raw = validRawConfig();
    raw.codeHost.git.remote = 'origin';
    expect(() => parseConfig(raw)).toThrow(/must not be one of codeHost.git.protectedRemotes/);
    const raw2 = validRawConfig();
    raw2.codeHost.git.protectedRemotes = ['<remote>'];
    expect(() => parseConfig(raw2)).toThrow(/protectedRemotes: still contains placeholders/);
  });
});

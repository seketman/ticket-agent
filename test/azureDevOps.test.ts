import { describe, expect, it } from 'vitest';
import { AzureDevOpsHttp, AzureDevOpsHttpError, type FetchFn } from '../src/adapters/azure-devops/http.js';
import { isAuthFailure } from '../src/core/ports.js';
import { buildAssignedWiql } from '../src/adapters/azure-devops/wiql.js';
import { AzureDevOpsWorkItemReader } from '../src/adapters/azure-devops/workItemReader.js';
import { parseConfig } from '../src/config/load.js';
import { silentLogger, validRawConfig } from './helpers/fixtures.js';

const OWNER = 'owner@example.com';

interface Call {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: any;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=utf-8' } });
}

function mockFetch(routes: Array<(c: Call) => Response | undefined>): { fetchFn: FetchFn; calls: Call[] } {
  const calls: Call[] = [];
  const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
    const call: Call = {
      method: init?.method ?? 'GET',
      url: String(input),
      headers: init?.headers as Record<string, string>,
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    };
    calls.push(call);
    for (const r of routes) {
      const res = r(call);
      if (res) return res;
    }
    throw new Error(`unexpected request ${call.method} ${call.url}`);
  }) as FetchFn;
  return { fetchFn, calls };
}

describe('azure devops http client', () => {
  it.each([
    'https://example.com',
    'http://dev.azure.com/example-org',
    'https://dev.azure.com.example.com/example-org',
    'https://dev.azure.com/example-org/../x',
    'https://example-org.visualstudio.com.example.com',
  ])('refuses to send the PAT to %s', (url) => {
    let calls = 0;
    const fetchFn = (async () => (calls++, json({}))) as FetchFn;
    expect(() => new AzureDevOpsHttp(url, 'pat-value-123456', fetchFn)).toThrow(/Refusing to send the PAT/);
    expect(() => new AzureDevOpsHttp(url, 'pat-value-123456', fetchFn)).not.toThrow(/pat-value-123456/);
    expect(calls).toBe(0);
  });

  it.each(['https://dev.azure.com/example-org', 'https://dev.azure.com/example-org/', 'https://example-org.visualstudio.com'])(
    'accepts %s',
    (url) => {
      expect(() => new AzureDevOpsHttp(url, 'pat-value-123456')).not.toThrow();
    },
  );
});

function reader(fetchFn: FetchFn, logger = silentLogger()) {
  const cfg = parseConfig(validRawConfig());
  return new AzureDevOpsWorkItemReader(
    new AzureDevOpsHttp(cfg.workItems.organizationUrl, 'pat-value-123456', fetchFn),
    cfg.workItems,
    cfg.owner.email,
    logger,
  );
}

const assigned = (id: number, uniqueName = OWNER) => ({
  id,
  fields: {
    'System.Id': id,
    'System.Title': `Item ${id}`,
    'System.State': 'New',
    'System.WorkItemType': 'Task',
    'System.AssignedTo': { uniqueName, displayName: 'Someone' },
    'System.ChangedDate': '2026-01-05T10:00:00Z',
  },
});

describe('WIQL owner filter', () => {
  const cfg = parseConfig(validRawConfig()).workItems;

  it('always starts with the owner filter, joined only by AND', () => {
    const q = buildAssignedWiql(cfg, OWNER, 'Example Project');
    expect(q).toMatch(/^SELECT \[System\.Id\] FROM WorkItems WHERE \[System\.AssignedTo\] = 'owner@example\.com' AND /);
    expect(q).toContain("[System.TeamProject] = 'Example Project'");
    expect(q).toContain("[System.State] = 'New'");
    expect(q).not.toMatch(/\bOR\b/i);
  });

  it('escapes quotes so config values cannot break out of the owner filter', () => {
    const evil = { ...cfg, states: { ...cfg.states, new: "New' OR [System.AssignedTo] <> '" } };
    const q = buildAssignedWiql(evil, OWNER, "P' OR 1=1 OR '");
    // Every quote inside a value is doubled, so the clause stays a literal.
    expect(q).toContain("[System.State] = 'New'' OR [System.AssignedTo] <> '''");
    expect(q).toContain("[System.TeamProject] = 'P'' OR 1=1 OR '''");
    expect(q.startsWith("SELECT [System.Id] FROM WorkItems WHERE [System.AssignedTo] = 'owner@example.com' AND ")).toBe(true);
  });

  it('the configured query cannot be raw WIQL that drops the owner filter', () => {
    const raw = validRawConfig();
    raw.workItems.query = 'SELECT [System.Id] FROM WorkItems';
    expect(() => parseConfig(raw)).toThrow(/workItems\.query/);
  });

  it('the adapter sends the owner-bound query and drops items assigned to anyone else', async () => {
    const { fetchFn, calls } = mockFetch([
      (c) => (c.url.includes('/_apis/wit/wiql') ? json({ workItems: [{ id: 1 }, { id: 2 }, { id: 3 }] }) : undefined),
      (c) =>
        c.url.includes('/_apis/wit/workitemsbatch')
          ? json({ value: [assigned(1), assigned(2, 'someone.else@example.com'), assigned(3, 'OWNER@EXAMPLE.COM')] })
          : undefined,
    ]);
    const items = await reader(fetchFn).findNewAssignments();
    expect(items.map((i) => i.id)).toEqual([1, 3]);

    const wiqlCall = calls[0]!;
    expect(wiqlCall.method).toBe('POST');
    expect(wiqlCall.url).toBe('https://dev.azure.com/example-org/Example%20Project/_apis/wit/wiql?$top=201&api-version=7.1');
    expect(wiqlCall.body.query).toContain("[System.AssignedTo] = 'owner@example.com'");
    expect(calls[1]!.body.ids).toEqual([1, 2, 3]);
  });

  it('sorts newest first in WIQL and returns items oldest first', async () => {
    expect(buildAssignedWiql(parseConfig(validRawConfig()).workItems, OWNER, 'P')).toMatch(/ORDER BY \[System\.Id\] DESC$/);
    const { fetchFn } = mockFetch([
      (c) => (c.url.includes('/wiql') ? json({ workItems: [{ id: 9 }, { id: 5 }, { id: 7 }] }) : undefined),
      (c) => (c.url.includes('/workitemsbatch') ? json({ value: [assigned(9), assigned(5), assigned(7)] }) : undefined),
    ]);
    expect((await reader(fetchFn).findNewAssignments()).map((i) => i.id)).toEqual([5, 7, 9]);
  });

  it('caps a poll at 200 items, keeps the newest, and warns', async () => {
    const newestFirst = Array.from({ length: 201 }, (_, k) => ({ id: 1000 - k }));
    const { fetchFn, calls } = mockFetch([
      (c) => (c.url.includes('/wiql') ? json({ workItems: newestFirst }) : undefined),
      (c) => (c.url.includes('/workitemsbatch') ? json({ value: c.body.ids.map((id: number) => assigned(id)) }) : undefined),
    ]);
    const logger = silentLogger();
    const items = await reader(fetchFn, logger).findNewAssignments();
    expect(items).toHaveLength(200);
    expect(items[items.length - 1]!.id).toBe(1000);
    expect(items[0]!.id).toBe(801); // id 800, the oldest, waits for a later poll
    const batchCalls = calls.filter((c) => c.url.includes('/workitemsbatch'));
    expect(batchCalls).toHaveLength(1);
    expect(batchCalls[0]!.body.ids).toHaveLength(200);
    expect(logger.lines.find((l) => l.event === 'workitems.capped')).toMatchObject({ level: 'warn', data: { cap: 200 } });
  });

  it('does not warn when the result is under the cap', async () => {
    const { fetchFn } = mockFetch([
      (c) => (c.url.includes('/wiql') ? json({ workItems: [{ id: 1 }] }) : undefined),
      (c) => (c.url.includes('/workitemsbatch') ? json({ value: [assigned(1)] }) : undefined),
    ]);
    const logger = silentLogger();
    await reader(fetchFn, logger).findNewAssignments();
    expect(logger.lines.some((l) => l.event === 'workitems.capped')).toBe(false);
  });

  it("skips the null entries errorPolicy 'omit' returns for unreadable items", async () => {
    const { fetchFn, calls } = mockFetch([
      (c) => (c.url.includes('/wiql') ? json({ workItems: [{ id: 1 }, { id: 2 }, { id: 3 }] }) : undefined),
      (c) => (c.url.includes('/workitemsbatch') ? json({ value: [assigned(1), null, { id: 3 }] }) : undefined),
    ]);
    expect((await reader(fetchFn).findNewAssignments()).map((i) => i.id)).toEqual([1]);
    expect(calls[1]!.body.errorPolicy).toBe('omit');
  });

  it('reads AssignedTo given as a "Display Name <email>" string', async () => {
    const asString = (id: number, value: string) => ({ ...assigned(id), fields: { ...assigned(id).fields, 'System.AssignedTo': value } });
    const { fetchFn } = mockFetch([
      (c) => (c.url.includes('/wiql') ? json({ workItems: [{ id: 1 }, { id: 2 }, { id: 3 }] }) : undefined),
      (c) =>
        c.url.includes('/workitemsbatch')
          ? json({
              value: [
                asString(1, 'Owner Name <Owner@Example.com>'),
                asString(2, 'Someone Else <someone.else@example.com>'),
                asString(3, 'owner@example.com'),
              ],
            })
          : undefined,
    ]);
    const items = await reader(fetchFn).findNewAssignments();
    expect(items.map((i) => [i.id, i.assignedTo])).toEqual([
      [1, 'Owner@Example.com'],
      [3, 'owner@example.com'],
    ]);
  });

  it('skips the batch call when nothing matches', async () => {
    const { fetchFn, calls } = mockFetch([(c) => (c.url.includes('/wiql') ? json({ workItems: [] }) : undefined)]);
    expect(await reader(fetchFn).findNewAssignments()).toEqual([]);
    expect(calls).toHaveLength(1);
  });
});

describe('Azure DevOps HTTP', () => {
  it('sends the PAT as HTTP Basic with an empty user', async () => {
    const { fetchFn, calls } = mockFetch([
      () => json({ authenticatedUser: { providerDisplayName: 'Owner', properties: { Account: { $value: OWNER } } } }),
    ]);
    const me = await reader(fetchFn).whoAmI();
    expect(me.uniqueName).toBe(OWNER);
    expect(calls[0]!.url).toBe('https://dev.azure.com/example-org/_apis/connectionData');
    expect(calls[0]!.headers.Authorization).toBe('Basic ' + Buffer.from(':pat-value-123456').toString('base64'));
  });

  it('treats an HTML sign-in page as an auth failure without echoing the token', async () => {
    const { fetchFn } = mockFetch([() => new Response('<html>sign in</html>', { status: 203, headers: { 'content-type': 'text/html' } })]);
    const err = await reader(fetchFn).whoAmI().catch((e: Error) => e);
    expect((err as Error).message).toMatch(/PAT is probably invalid or expired/);
    expect((err as Error).message).not.toContain('pat-value-123456');
  });

  it('reports 401 with a PAT hint', async () => {
    const { fetchFn } = mockFetch([() => json({ message: 'nope' }, 401)]);
    await expect(reader(fetchFn).whoAmI()).rejects.toThrow(/HTTP 401; check the PAT/);
  });

  it('reports a 503 with an HTML page as an outage, not a bad PAT', async () => {
    const { fetchFn } = mockFetch([() => new Response('<html>Service Unavailable</html>', { status: 503, headers: { 'content-type': 'text/html' } })]);
    const err = (await reader(fetchFn).whoAmI().catch((e: Error) => e)) as AzureDevOpsHttpError;
    expect(err).toBeInstanceOf(AzureDevOpsHttpError);
    expect(err.message).toMatch(/HTTP 503/);
    expect(err.message).not.toMatch(/PAT/);
    expect(err.kind).toBe('server');
    expect(isAuthFailure(err)).toBe(false);
  });

  it('reports 429 as rate limiting with the Retry-After delay', async () => {
    const { fetchFn } = mockFetch([
      () => new Response('<html>slow down</html>', { status: 429, headers: { 'content-type': 'text/html', 'retry-after': '30' } }),
    ]);
    const err = (await reader(fetchFn).whoAmI().catch((e: Error) => e)) as AzureDevOpsHttpError;
    expect(err.kind).toBe('rate-limited');
    expect(err.retryAfterSeconds).toBe(30);
    expect(err.message).toMatch(/HTTP 429, rate limited; retry after 30s/);
    expect(isAuthFailure(err)).toBe(false);
  });

  it('marks 401 and sign-in pages as auth failures', async () => {
    for (const res of [json({}, 401), json({}, 403), new Response('<html/>', { status: 203, headers: { 'content-type': 'text/html' } })]) {
      const { fetchFn } = mockFetch([() => res]);
      const err = await reader(fetchFn).whoAmI().catch((e: Error) => e);
      expect(isAuthFailure(err)).toBe(true);
    }
  });

  it('names the request when a JSON body does not parse', async () => {
    const { fetchFn } = mockFetch([() => new Response('{ truncated', { status: 200, headers: { 'content-type': 'application/json' } })]);
    const err = (await reader(fetchFn).whoAmI().catch((e: Error) => e)) as AzureDevOpsHttpError;
    expect(err.kind).toBe('protocol');
    expect(err.message).toMatch(/^GET \/_apis\/connectionData: response body is not valid JSON/);
  });

  it('cancels the body of a response it rejects', async () => {
    let cancelled = false;
    const body = new ReadableStream({ cancel: () => void (cancelled = true) });
    const { fetchFn } = mockFetch([() => new Response(body, { status: 502, headers: { 'content-type': 'text/html' } })]);
    await reader(fetchFn).whoAmI().catch(() => {});
    expect(cancelled).toBe(true);
  });

  it('missingFields compares reference names case-insensitively', async () => {
    const { fetchFn } = mockFetch([
      (c) =>
        c.url.includes('/_apis/wit/fields')
          ? json({ value: [{ referenceName: 'Microsoft.VSTS.Scheduling.StartDate' }, { referenceName: 'System.Title' }] })
          : undefined,
    ]);
    const missing = await reader(fetchFn).missingFields(['microsoft.vsts.scheduling.startdate', 'Custom.Missing']);
    expect(missing).toEqual(['Custom.Missing']);
  });
});

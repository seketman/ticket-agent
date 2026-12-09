/** Minimal Azure DevOps REST client. PAT over HTTP Basic: empty user, PAT as password. */
import { AZURE_DEVOPS_ORG_URL, AZURE_DEVOPS_ORG_URL_HINT } from '../../config/schema.js';

export type FetchFn = typeof fetch;

/**
 * `kind` tells callers how to react:
 * - `auth`: the PAT was refused (401/403, or a sign-in page instead of JSON). Retrying will not help.
 * - `rate-limited`: HTTP 429; `retryAfterSeconds` when the service said.
 * - `server`: 5xx; a DevOps outage, not a credential problem.
 * - `client`: any other 4xx.
 * - `protocol`: the response could not be read as the expected JSON.
 */
export type AzureDevOpsErrorKind = 'auth' | 'rate-limited' | 'server' | 'client' | 'protocol';

export class AzureDevOpsHttpError extends Error {
  /** Read by the poller (through `isAuthFailure`) to back off instead of retrying every interval. */
  readonly authFailure: boolean;

  constructor(
    message: string,
    readonly status: number,
    readonly kind: AzureDevOpsErrorKind,
    readonly retryAfterSeconds?: number,
  ) {
    super(message);
    this.name = 'AzureDevOpsHttpError';
    this.authFailure = kind === 'auth';
  }
}

export const API_VERSION = '7.1';

export class AzureDevOpsHttp {
  private readonly authHeader: string;
  private readonly orgUrl: string;

  constructor(
    organizationUrl: string,
    pat: string,
    private readonly fetchFn: FetchFn = fetch,
    private readonly timeoutMs = 30_000,
  ) {
    // Config validation already checks this; re-checked here because this is where the PAT leaves the process.
    if (!AZURE_DEVOPS_ORG_URL.test(organizationUrl)) {
      throw new Error(`Refusing to send the PAT to "${organizationUrl}": ${AZURE_DEVOPS_ORG_URL_HINT}.`);
    }
    this.orgUrl = organizationUrl.replace(/\/+$/, '');
    this.authHeader = 'Basic ' + Buffer.from(`:${pat}`, 'utf8').toString('base64');
  }

  /**
   * `pathAndQuery` is relative to the organization URL, e.g. "/_apis/connectionData".
   * `bodyType` defaults to JSON; work-item updates send "application/json-patch+json".
   * A `Uint8Array` body is sent as is (attachment uploads, "application/octet-stream"); any other is JSON.
   */
  async request<T>(
    method: 'GET' | 'POST' | 'PATCH',
    pathAndQuery: string,
    body?: unknown,
    bodyType = 'application/json',
  ): Promise<T> {
    const url = this.orgUrl + pathAndQuery;
    const res = await this.fetchFn(url, {
      method,
      headers: {
        Authorization: this.authHeader,
        Accept: 'application/json',
        ...(body !== undefined ? { 'Content-Type': bodyType } : {}),
      },
      body: body === undefined ? undefined : body instanceof Uint8Array ? (body as Uint8Array<ArrayBuffer>) : JSON.stringify(body),
      redirect: 'manual',
      signal: AbortSignal.timeout(this.timeoutMs),
    });

    const where = `${method} ${pathAndQuery.split('?')[0]}`;
    const fail = async (message: string, kind: AzureDevOpsErrorKind, retryAfterSeconds?: number): Promise<never> => {
      await discardBody(res);
      throw new AzureDevOpsHttpError(`${where}: ${message}`, res.status, kind, retryAfterSeconds);
    };

    if (res.status === 401 || res.status === 403) {
      return fail(`HTTP ${res.status}; check the PAT, its scopes and its expiry`, 'auth');
    }
    // Outages and throttling come before the content-type heuristic below: an
    // HTML error page from a 5xx must not be reported as a bad PAT.
    if (res.status === 429) {
      const retryAfter = parseRetryAfter(res.headers.get('retry-after'));
      return fail(`HTTP 429, rate limited${retryAfter !== undefined ? `; retry after ${retryAfter}s` : ''}`, 'rate-limited', retryAfter);
    }
    if (res.status >= 500) {
      return fail(`HTTP ${res.status}, Azure DevOps is unavailable or failing; not a credential problem`, 'server');
    }
    // An invalid PAT can yield a redirect or a 203 with an HTML sign-in page instead of a 401.
    const contentType = res.headers.get('content-type') ?? '';
    if ((res.status >= 300 && res.status < 400) || res.status === 203) {
      return fail(`unexpected response (HTTP ${res.status}, ${contentType || 'no content type'}); the PAT is probably invalid or expired`, 'auth');
    }
    if (!res.ok) {
      // Only a JSON error body is worth quoting; an HTML page is noise.
      if (!contentType.includes('application/json')) return fail(`HTTP ${res.status}`, 'client');
      const text = await res.text().catch(() => '');
      throw new AzureDevOpsHttpError(`${where}: HTTP ${res.status} ${text.slice(0, 300)}`.trimEnd(), res.status, 'client');
    }
    if (!contentType.includes('application/json')) {
      return fail(`unexpected response (HTTP ${res.status}, ${contentType || 'no content type'}); the PAT is probably invalid or expired`, 'auth');
    }
    try {
      return (await res.json()) as T;
    } catch (err) {
      throw new AzureDevOpsHttpError(`${where}: response body is not valid JSON (${(err as Error).message})`, res.status, 'protocol');
    }
  }
}

/** Releases the connection without reading a body we won't use. */
async function discardBody(res: Response): Promise<void> {
  if (res.bodyUsed || !res.body) return;
  await res.body.cancel().catch(() => {});
}

function parseRetryAfter(value: string | null): number | undefined {
  if (!value) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds;
  const date = Date.parse(value);
  return Number.isNaN(date) ? undefined : Math.max(0, Math.ceil((date - Date.now()) / 1000));
}

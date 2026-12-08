import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { Config } from '../../src/config/schema.js';
import type { Logger } from '../../src/logging/logger.js';
import type { WorkItemSummary } from '../../src/core/ports.js';

const root = path.resolve(import.meta.dirname, '..', '..');

/** config.example.json with M0 placeholders filled by neutral test values. */
export function validRawConfig(): Record<string, any> {
  const raw = JSON.parse(readFileSync(path.join(root, 'config.example.json'), 'utf8'));
  raw.forbiddenTerms = ['acme-secret', 'example-corp'];
  raw.timezone = 'UTC';
  raw.sandbox = true; // required, no default
  raw.owner = { email: 'owner@example.com', githubAccount: 'example-owner' };
  raw.language.work = 'en';
  raw.language.owner = 'en';
  raw.workItems.organizationUrl = 'https://dev.azure.com/example-org';
  raw.workItems.project = 'Example Project';
  raw.workItems.auth = { method: 'pat', secretRef: 'env:AZDO_PAT', expiresAt: '2099-12-31' };
  raw.codeHost.repo = 'example-org/example-repo';
  raw.codeHost.git.remote = 'upstream';
  raw.codeHost.git.protectedRemotes = ['origin'];
  delete raw.codeHost.clone;
  raw.stack = { summary: 'TypeScript service', testCommands: ['npm test'] };
  raw.app = {
    setup: [{ name: 'web-packages', cmd: 'npm ci', cwd: 'web', env: {}, timeoutMinutes: 15 }],
    start: [
      { name: 'api', cmd: 'npm run api', cwd: '.', env: { APP_ENV: 'Development' }, healthUrl: 'https://localhost:5001/health', startupTimeoutMinutes: 10 },
      { name: 'web', cmd: 'npm start', cwd: 'web', env: {}, healthUrl: 'https://localhost:3000', startupTimeoutMinutes: 10, ports: [] },
    ],
    smoke: { baseUrl: 'https://localhost:3000', screenshotDirs: [] },
  };
  // M0 behavior by default (poll only); workflow tests switch to the local mailbox.
  raw.mailbox = { adapter: 'graph', tenantId: '<tenant>', appId: '<app>', subjectPrefix: '[Ticket Agent]', auth: { secretRef: 'dpapi:graph' } };
  return raw;
}

/**
 * An agent.command that passes the startup check on this platform. Windows requires the full
 * path of an existing .exe, so there the Node binary stands in (the tests never spawn it: their
 * runner is scripted); elsewhere "claude" is looked up on PATH and need not exist.
 */
export const AGENT_COMMAND = process.platform === 'win32' ? process.execPath : 'claude';

/** An agent.command that is well formed on this platform but does not exist. */
export const MISSING_AGENT_COMMAND = process.platform === 'win32' ? 'C:\\no\\such\\claude.exe' : '/no/such/claude';

export function silentLogger(): Logger & { lines: Array<{ level: string; event: string; data?: unknown }> } {
  const lines: Array<{ level: string; event: string; data?: unknown }> = [];
  const push = (level: string) => (event: string, data?: unknown) => lines.push({ level, event, data });
  return { lines, debug: push('debug'), info: push('info'), warn: push('warn'), error: push('error'), redact: () => {} };
}

export function workItem(id: number, overrides: Partial<WorkItemSummary> = {}): WorkItemSummary {
  return {
    id,
    title: `Item ${id}`,
    state: 'New',
    type: 'Task',
    assignedTo: 'owner@example.com',
    changedDate: '2026-01-05T10:00:00Z',
    url: `https://dev.azure.com/example-org/Example%20Project/_workitems/edit/${id}`,
    ...overrides,
  };
}

export type { Config };

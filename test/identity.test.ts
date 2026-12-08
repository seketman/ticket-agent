import { describe, expect, it } from 'vitest';
import { parseConfig } from '../src/config/load.js';
import { IdentityMismatchError, verifyOwnerIdentity } from '../src/core/identity.js';
import type { Adapters } from '../src/orchestrator.js';
import { preflight, StartupError } from '../src/orchestrator.js';
import { GhIdentity } from '../src/adapters/github/ghIdentity.js';
import { CodeHostApiError } from '../src/core/ports.js';
import type { ProcessRunner } from '../src/core/process.js';
import { silentLogger, validRawConfig } from './helpers/fixtures.js';

const owner = { email: 'owner@example.com', githubAccount: 'example-owner' };

function adapters(devopsUser: string | Error, ghLogin: string | Error, missing: string[] = []): Adapters {
  return {
    workItems: {
      whoAmI: async () => {
        if (devopsUser instanceof Error) throw devopsUser;
        return { uniqueName: devopsUser };
      },
      missingFields: async () => missing,
      findNewAssignments: async () => [],
    },
    workItemDetails: {
      getWorkItem: async () => {
        throw new Error('not used');
      },
    },
    codeHost: {
      activeLogin: async () => {
        if (ghLogin instanceof Error) throw ghLogin;
        return ghLogin;
      },
    },
  };
}

describe('owner identity', () => {
  it('passes when both identities match, ignoring case', async () => {
    await expect(verifyOwnerIdentity(owner, adapters('Owner@Example.com', 'EXAMPLE-OWNER'))).resolves.toBeUndefined();
  });

  it('refuses when the DevOps user differs', async () => {
    const err = await verifyOwnerIdentity(owner, adapters('someone.else@example.com', 'example-owner')).catch((e) => e);
    expect(err).toBeInstanceOf(IdentityMismatchError);
    expect(err.mismatches).toHaveLength(1);
    expect(err.message).toMatch(/work items: credentials authenticate as "someone.else@example.com"/);
  });

  it('refuses when the gh account differs', async () => {
    await expect(verifyOwnerIdentity(owner, adapters('owner@example.com', 'other-login'))).rejects.toThrow(
      /code host: active account is "other-login"/,
    );
  });

  it('reports every failure at once, including unreachable services', async () => {
    const err = await verifyOwnerIdentity(owner, adapters(new Error('HTTP 401'), 'other-login')).catch((e) => e);
    expect(err.mismatches).toHaveLength(2);
    expect(err.message).toContain('could not read the authenticated user (HTTP 401)');
  });
});

describe('preflight (refuse to start)', () => {
  const config = parseConfig(validRawConfig());
  const now = new Date('2026-06-01T09:00:00Z');

  it('passes with matching identities and known fields', async () => {
    const logger = silentLogger();
    await preflight(config, adapters('owner@example.com', 'example-owner'), logger, now);
    expect(logger.lines.map((l) => l.event)).toEqual(['identity.verified', 'fields.verified']);
  });

  it('refuses to start on an identity mismatch', async () => {
    await expect(preflight(config, adapters('intruder@example.com', 'example-owner'), silentLogger(), now)).rejects.toBeInstanceOf(
      IdentityMismatchError,
    );
  });

  it('refuses to start when a configured field does not exist', async () => {
    await expect(
      preflight(config, adapters('owner@example.com', 'example-owner', ['Microsoft.VSTS.Scheduling.StartDate']), silentLogger(), now),
    ).rejects.toThrow(/do not exist in the project: Microsoft.VSTS.Scheduling.StartDate/);
  });

  it('refuses to start with an expired PAT and warns when it is close', async () => {
    const raw = validRawConfig();
    raw.workItems.auth.expiresAt = '2026-06-01';
    await expect(preflight(parseConfig(raw), adapters('owner@example.com', 'example-owner'), silentLogger(), now)).rejects.toBeInstanceOf(
      StartupError,
    );

    raw.workItems.auth.expiresAt = '2026-06-03';
    const logger = silentLogger();
    await preflight(parseConfig(raw), adapters('owner@example.com', 'example-owner'), logger, now);
    expect(logger.lines[0]).toMatchObject({ level: 'warn', event: 'auth.pat-expiring', data: { daysLeft: 1 } });
  });
});

describe('gh identity', () => {
  it('reads the active login from gh api user', async () => {
    const calls: string[][] = [];
    const run: ProcessRunner = async (cmd, args) => {
      calls.push([cmd, ...args]);
      return { code: 0, stdout: 'example-owner\n', stderr: '' };
    };
    expect(await new GhIdentity(run).activeLogin()).toBe('example-owner');
    expect(calls).toEqual([['gh', 'api', 'user', '--jq', '.login']]);
  });

  it('fails when gh is not logged in: an auth failure', async () => {
    const run: ProcessRunner = async () => ({ code: 1, stdout: '', stderr: 'gh auth login required' });
    const err = await new GhIdentity(run).activeLogin().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CodeHostApiError);
    expect(err).toMatchObject({ status: 401, options: { authFailed: true } });
    expect(String(err)).toMatch(/gh auth login/);
  });

  it('a timeout, a network error or a 5xx is a plain failure (retried), not an auth failure', async () => {
    for (const r of [
      { code: 1, stdout: '', stderr: '', timedOut: true },
      { code: 1, stdout: '', stderr: 'error connecting to api.github.com' },
      { code: 1, stdout: '', stderr: 'gh: Server Error (HTTP 502)' },
    ]) {
      const err = await new GhIdentity(async () => r).activeLogin().catch((e: unknown) => e);
      expect(err).toBeInstanceOf(Error);
      expect(err).not.toBeInstanceOf(CodeHostApiError);
    }
  });
});

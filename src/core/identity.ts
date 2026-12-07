import type { CodeHostIdentity, WorkItemReader } from './ports.js';

export class IdentityMismatchError extends Error {
  constructor(readonly mismatches: string[]) {
    super(`Refusing to start: owner identity check failed.\n  - ${mismatches.join('\n  - ')}`);
    this.name = 'IdentityMismatchError';
  }
}

export interface OwnerIdentity {
  email: string;
  githubAccount: string;
}

const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/**
 * Every credential must prove it belongs to the owner. Throws
 * IdentityMismatchError listing every mismatch (all checks run, so one start
 * attempt reports everything wrong). The Graph mailbox's `/me` joins when
 * that adapter exists (deferred: design open item 1); the local mailbox has no
 * credential to check.
 */
export async function verifyOwnerIdentity(
  owner: OwnerIdentity,
  sources: { workItems: Pick<WorkItemReader, 'whoAmI'>; codeHost: CodeHostIdentity },
): Promise<void> {
  const mismatches: string[] = [];

  const [devops, gh] = await Promise.allSettled([sources.workItems.whoAmI(), sources.codeHost.activeLogin()]);

  if (devops.status === 'rejected') {
    mismatches.push(`work items: could not read the authenticated user (${errorMessage(devops.reason)})`);
  } else if (!same(devops.value.uniqueName, owner.email)) {
    mismatches.push(
      `work items: credentials authenticate as "${devops.value.uniqueName}", but owner.email is "${owner.email}"`,
    );
  }

  if (gh.status === 'rejected') {
    mismatches.push(`code host: could not read the active account (${errorMessage(gh.reason)})`);
  } else if (!same(gh.value, owner.githubAccount)) {
    mismatches.push(`code host: active account is "${gh.value}", but owner.githubAccount is "${owner.githubAccount}"`);
  }

  if (mismatches.length) throw new IdentityMismatchError(mismatches);
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

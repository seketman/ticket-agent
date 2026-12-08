import { CodeHostApiError, type CodeHostIdentity } from '../../core/ports.js';
import type { ProcessRunner } from '../../core/process.js';

/**
 * GitHub identity through the `gh` CLI: `gh api user` answers with the
 * account `gh` is currently using for github.com.
 */
export class GhIdentity implements CodeHostIdentity {
  constructor(
    private readonly run: ProcessRunner,
    private readonly gh = 'gh',
  ) {}

  async activeLogin(): Promise<string> {
    const result = await this.run(this.gh, ['api', 'user', '--jq', '.login']);
    const login = result.stdout.trim();
    if (result.code === 0 && login && !result.timedOut && !result.aborted) return login;
    const said = result.stderr.trim().slice(0, 300) || 'no output';
    const how = result.aborted ? 'aborted' : result.timedOut ? 'timed out' : `exit ${result.code}`;
    // Not logged in (or a refused token) needs the owner; a timeout, network error or 5xx is worth a retry.
    if (!result.timedOut && !result.aborted && /gh auth login|not logged in|bad credentials|HTTP 401|authentication required/i.test(said)) {
      throw new CodeHostApiError(`"gh api user" failed (${how}): ${said}. Run "gh auth login".`, 401, { authFailed: true });
    }
    throw new Error(`"gh api user" failed (${how}): ${said}.`);
  }
}

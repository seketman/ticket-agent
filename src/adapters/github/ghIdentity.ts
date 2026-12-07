import type { CodeHostIdentity } from '../../core/ports.js';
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
    if (result.code !== 0 || !login) {
      throw new Error(`"gh api user" failed (exit ${result.code}): ${result.stderr.trim().slice(0, 300) || 'no output'}. Run "gh auth login".`);
    }
    return login;
  }
}

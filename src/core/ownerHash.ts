import { createHash } from 'node:crypto';
import path from 'node:path';

/** Stable, non-reversible directory name for one owner's data. */
export function ownerHash(email: string): string {
  return createHash('sha256').update(email.trim().toLowerCase(), 'utf8').digest('hex').slice(0, 16);
}

export interface DataPaths {
  root: string;
  stateDb: string;
  logs: string;
  secrets: string;
  lockFile: string;
  /** The agent's git workspace, outside data/ so model runs may work there. */
  workspace: string;
  /** The agent's own clone of the project repo. */
  clone: string;
  /** One git worktree per ticket, made from the agent's clone. */
  worktrees: string;
}

export function dataPaths(baseDir: string, ownerEmail: string): DataPaths {
  const hash = ownerHash(ownerEmail);
  const root = path.join(baseDir, 'data', hash);
  const workspace = path.join(baseDir, 'workspace', hash);
  return {
    workspace,
    clone: path.join(workspace, 'clone'),
    worktrees: path.join(workspace, 'worktrees'),
    root,
    stateDb: path.join(root, 'state.db'),
    logs: path.join(root, 'logs'),
    secrets: path.join(root, 'secrets'),
    lockFile: path.join(root, 'orchestrator.lock'),
  };
}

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
}

export function dataPaths(baseDir: string, ownerEmail: string): DataPaths {
  const root = path.join(baseDir, 'data', ownerHash(ownerEmail));
  return {
    root,
    stateDb: path.join(root, 'state.db'),
    logs: path.join(root, 'logs'),
    secrets: path.join(root, 'secrets'),
    lockFile: path.join(root, 'orchestrator.lock'),
  };
}

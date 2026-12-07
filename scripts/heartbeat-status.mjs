#!/usr/bin/env node
// Checks, from the owner's machine, that the runner's orchestrator is alive,
// by reading the heartbeat status file through the owner's `gh` (read only).
//
// Usage:
//   node scripts/heartbeat-status.mjs --repo <owner>/<name> --path <file> [--max-age <seconds>]
//
// Exit codes: 0 running and updated within --max-age (default 1800 s),
// 1 stale, 2 halted or stopped, 3 the status could not be read.

import { main } from './lib/heartbeat-status.mjs';

process.exitCode = main(process.argv.slice(2));

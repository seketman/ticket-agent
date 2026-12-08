#!/usr/bin/env node
/**
 * PreToolUse hook entry for model runs: reads the tool call from stdin, exits
 * 0 to allow it or 2 (reason on stderr) to deny it. The rules live in
 * ./lib/guard.mjs (see its header for the limits).
 *
 * Fails closed wherever this process still runs: a configuration, input,
 * import or rule error, an uncaught exception or rejection, and a watchdog
 * that denies after WATCHDOG_MS. The rules run in a worker thread, so the
 * watchdog fires even if they never return. Two cases remain fail-open, and
 * only Claude Code decides them: Claude Code killing the hook at its own
 * timeout, and node not starting at all (checkGuard proves the hook denies
 * at the start of every shell run, which covers the second only then).
 */
const WATCHDOG_MS = 5000;

function deny(reason) {
  try {
    process.stderr.write(`Denied by the ticket-agent guard: ${reason}\n`);
  } finally {
    process.exit(2);
  }
}

const why = (err) => (err instanceof Error ? err.message : String(err));
process.on('uncaughtException', (err) => deny(`guard error, denied: ${why(err)}`));
process.on('unhandledRejection', (err) => deny(`guard error, denied: ${why(err)}`));
setTimeout(() => deny(`the guard did not decide within ${WATCHDOG_MS} ms, denied`), WATCHDOG_MS).unref();

try {
  const { Worker } = await import('node:worker_threads');
  const { guardFromEnv } = await import('./lib/guard.mjs');
  const guard = guardFromEnv();
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  const input = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  const lib = new URL('./lib/guard.mjs', import.meta.url).href;
  const worker = new Worker(
    `const { parentPort, workerData } = require('node:worker_threads');
     import(workerData.lib)
       .then(({ decide }) => parentPort.postMessage({ reason: decide(workerData.input, workerData.guard) }))
       .catch((err) => parentPort.postMessage({ error: err instanceof Error ? err.message : String(err) }));`,
    { eval: true, workerData: { lib, input, guard } },
  );
  const answer = await new Promise((resolve, reject) => {
    worker.once('message', resolve);
    worker.once('error', reject);
    worker.once('exit', (code) => reject(new Error(`the rules exited (${code}) without a decision`)));
  });
  if (answer.error !== undefined) deny(`guard error, denied: ${answer.error}`);
  else if (answer.reason) deny(answer.reason);
  else process.exit(0);
} catch (err) {
  deny(`guard error, denied: ${why(err)}`);
}

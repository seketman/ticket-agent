# Operate the agent

Day-to-day tasks once the runner is [set up](setup.md). Config keys are described in [configuration.md](configuration.md); the reasoning behind each behavior is in [design.md](design.md).

## What the agent does with a ticket

Current status: see the [README](../README.md).

1. The orchestrator proves the owner's identity and polls Azure DevOps for new assignments into a durable SQLite inbox.
2. It analyzes each one with Claude Code in its own clone of the repo.
3. It proposes an estimate in hours at **Gate 1** (an email written as a file; no date range).
4. On `APPROVE` it makes the first ticket writes (the type's `active` state, Original Estimate, Start Date), which sandbox mode records locally instead of sending.
5. It implements the ticket in its own git worktree, runs the configured tests, reviews the change and fixes the findings until a review comes back clean.
6. It starts the app from that worktree and checks the acceptance criteria in Chrome (the acceptance test).
7. When the acceptance test passes, it pushes the branch, opens the pull request and sends **Gate 2**.
8. On `APPROVE` it squash-merges, logs the hours, writes the Finish Date, sets the type's `resolved` state, records the ticket's metrics (durations, lines of code) and removes the worktree. The last completed tickets' metrics calibrate the next estimates.

In sandbox mode every code-host write (push, PR, merge, PR close, issue edit) is recorded locally like the tracker writes, and nothing reaches GitHub.

## Start and stop the agent

```sh
node dist/main.js check    # startup checks + list current new assignments; writes nothing
node dist/main.js start    # run the orchestrator until Ctrl+C
```

**Startup refuses to run** if the config is invalid, the PAT is expired, the DevOps or `gh` identity is not the owner, or a configured field reference name doesn't exist.

**Logs and state:**

| What | Where |
|---|---|
| Logs (JSONL) | `data/<owner-hash>/logs/orchestrator.jsonl` (`TICKET_AGENT_LOG_LEVEL=debug` for poll details) |
| State | `data/<owner-hash>/state.db` |

**Stopping** (Ctrl+C, or closing its console window) stops every process the agent started: model runs, test commands and the app under acceptance test, each as a whole process tree (issue #1).

- A second Ctrl+C, or closing the window, stops them at once instead of waiting up to 2 minutes for the step in progress.
- On shutdown a step still running after 2 minutes is killed and handed out again, without spending one of its attempts.
- If the agent was killed outright, the next start stops an app it left running only when it can prove the process is its own; anything else still blocks with `app-port-busy`.

To run it at logon on Windows, see [Start at logon](setup.md#7-start-at-logon-windows).

## Store a secret on Windows

Use PowerShell's own hidden prompt and pipe the value in. Paste the token at the `Value:` prompt (right-click or Ctrl+V):

```powershell
$s = Read-Host 'Value' -AsSecureString; [Net.NetworkCredential]::new('', $s).Password | node dist\main.js secret set azdo; Remove-Variable s
```

Replace `azdo` with the secret's name (e.g. `heartbeat`). Avoid two traps:

- The hidden prompt of a bare `secret set` can read Ctrl+V as a key instead of pasting.
- `Get-Clipboard | ...` stores whatever is in the clipboard, which is often the command you just copied.

`secret set` refuses values with spaces, line breaks or control characters, or shorter than 20 characters, and reads the value back before it reports success.

## Run in sandbox with the local mailbox

Set `"sandbox": true` and `"mailbox": { "adapter": "local", ... }`, then `start`. The agent analyzes new assignments, proposes an estimate and opens Gate 1, but writes nothing to the tracker: every write is recorded in the state database instead.

- `sandbox` is required (no default), so live mode is never reached by leaving it out. `start` logs the mode, and `check` and `status` print it.
- Gate emails are files under `data/<owner-hash>/mailbox/outbox/` (open the `.html` in a browser).
- With a `graph` mailbox the workflow stays off and the agent only polls, as in M0.

```sh
node dist/main.js status                     # read-only: tickets, states, open gates, metrics, recorded sandbox writes
```

## Answer a gate

Reply with the `reply` command and the work item id:

```sh
node dist/main.js reply 123 APPROVE           # answer the open gate of work item 123
node dist/main.js reply 123 "REJECT duplicate"
node dist/main.js reply 123 - < answers.txt   # free-text answers (multi-line) trigger a new analysis (at most workflow.maxAnswerRounds)
node dist/main.js reply 123 RETRY             # a blocked ticket: run the failed step again
node dist/main.js reply 123 "RETRY base"      # a blocked ticket: merge the latest base branch into its branch first, then review again
```

For Gate 2 replies (`APPROVE hours=<n>`, `CHANGES ...`), see [Review the pull request and answer Gate 2](#review-the-pull-request-and-answer-gate-2). For `RETRY`, see [Unblock a ticket](#unblock-a-ticket).

## Reset a sandbox ticket

Stop the agent, then reset the ticket. It goes back to `NEW` as if newly assigned: at the next `start` the agent checks it is still yours, analyzes it again and sends a new Gate 1. Use it to redo a sandbox ticket from the start (say, a Gate 1 answered too quickly).

```sh
node dist/main.js reset 123          # dry run: lists what would be removed, changes nothing
node dist/main.js reset 123 --yes    # do it, then start the agent again
```

The dry run opens the state database read-only and changes nothing. With `--yes`, in order:

1. It removes the ticket's worktree and local branch. If that fails, nothing else is touched.
2. It moves the acceptance test artifacts to `artifacts/<id>.reset-<timestamp>/`.
3. In one database transaction, it removes the ticket's gates (old replies are ignored), its pending inbox events, its recorded tracker writes, its simulated branch and pull request and its metrics. The run history stays for audit.

If it stops after the worktree was removed, it says so: run it again before starting the agent.

**It refuses:**

- outside sandbox mode;
- for a ticket with anything sent (or attempted) for real (live tracker writes, a real push or PR);
- while the agent is running.

After upgrading to this version, `status` works once `start` or `reset --yes` has migrated the database. Details: [Reset a sandbox ticket](design.md#reset-a-sandbox-ticket).

## Unblock a ticket

Fix the cause and reply `RETRY`. When a step keeps failing (or an event is dead-lettered), the ticket is `BLOCKED` and you get a block email.

**When the agent waits instead of blocking:**

- **Claude login problem:** the agent claims no work, re-checks it every 5 minutes and resumes by itself once it is fixed.
- **Clone cannot be fetched** (code host or network down): no ticket is blocked at first. The agent holds work that needs the clone with a backoff up to an hour (gate replies are still handled), tells you once it lasts more than an hour and again every day, and resumes once a fetch works.
- **After a day of failed fetches** it stops waiting: those tickets are blocked after their last attempt, so fix the cause (base branch, credential, network) and reply `RETRY`.

### Retry on the latest base branch (`RETRY base`)

Reply `RETRY base` when the failure comes from the base branch rather than the ticket (another team's merge broke the build, and the fix has since landed). With `language.owner` `es` it is `REINTENTAR base`; nothing else goes on that line.

- The agent fetches the current `<remote>/<baseBranch>` and merges it into the ticket branch with a merge commit (never a rebase or a force-push, so an open PR is simply updated by the next push).
- It sends the ticket back through review, acceptance test and Gate 2 with fresh review and fix-cycle budgets.
- If the branch already contains it, it is a plain `RETRY`.
- A conflict is aborted, nothing changes, and a new block email (`base-update-conflict`) lists the conflicted files.
- The merge commit is not listed among the ticket's commits (PR body, squash body, Gate 2).

Block emails offer it whenever it applies: the ticket has a finished implementation on its branch, was not blocked while merging, and has no change request of yours waiting to be applied (reply `RETRY` for those first). Details: [RETRY base](design.md#retry-base).

## Handle test suites that already fail on the base branch

Give such a command as an object, with `{results}` where the runner writes its result files (issue #2). A plain `stack.testCommands` string passes only on exit 0, so pre-existing failures would block every ticket.

```json
"testCommands": [
  "npm run lint",
  { "run": "dotnet test MyApp.Tests --logger trx --results-directory {results}", "results": { "format": "trx" } }
]
```

`{results}` becomes an empty directory the agent creates for each run (do not quote it). `"format": "junit"` reads JUnit XML (`*.xml`).

**How the verdict is reached:**

1. The agent runs the same command once on the ticket's base commit in a scratch worktree, before running anything on the ticket, and keeps that base's results in the state database.
2. The command passes when every test failing on the ticket also fails on the base (and, when the run exits non-zero, its results agree with their own summary and still list the tests that pass on the base).
3. New failures get one more run of the command before they count.

The review, the fix and Gate 2 list the new failures and the tests the ticket fixed; pre-existing failures appear as a count.

**Fallback to the exit code:** if no result file can be read, the base run gives none, or those checks fail, the exit code decides and the log says why (`tests.results-unparsed`, `tests.baseline-unavailable`, `tests.results-inconsistent`, `tests.results-incomplete`).

Test names must be stable between runs: data-driven tests with random values in their names count as new failures.

## Prepare the acceptance test

Before an acceptance test can work:

- Chrome is open in the profile the agent uses, with the Claude extension connected.
- You are logged in to the app at `baseUrl` in that profile.
- The extension's site permission covers only the `baseUrl` origin.
- The app's ports are free: the agent never stops a process it did not start.

The acceptance test (internally the `smoke` phase: config keys, states, block steps and artifact folders keep that name):

1. starts the app from the ticket's worktree (configured under `app`, see [`app`](configuration.md#app));
2. runs one `claude -p --chrome` session that checks the acceptance criteria of the ticket and its parent story in a real browser;
3. stops the app;
4. decides the verdict itself from the per-criterion results.

Like implement and fix, the acceptance test runs only in sandbox mode, unless [the time-boxed exception](#run-implement-and-fix-live-for-a-limited-trial) is active. It may change data in the development database.

## Fix an acceptance test block

Fix the cause and reply `RETRY`. An acceptance test blocks the ticket, with a block email, on:

| Step | What to do |
|---|---|
| `app-port-busy` | Free the port. |
| `app-setup`, `app-start` | Read the output tail, in the email and under `data/<owner-hash>/artifacts/<id>/smoke-<n>/`. |
| `app-orphan` | An app process could not be stopped: end it. |
| `smoke-login` | Log in to the app in the agent's Chrome profile. |
| `smoke-browser` | Open Chrome with the extension connected. |
| `smoke-unverified` | Nothing could be checked: prepare the data it needs. Or, when a browser cannot check these criteria at all (e.g. a backend-only change), check them by hand and reply `RETRY unverified` (`REINTENTAR unverified` with `language.owner` `es`) to go on to Gate 2 without a new run, where the merge still needs your `APPROVE`. |
| `smoke-limit` | Still failing after `workflow.maxFixCycles`. |
| `isolation` | The app changed the clone. |

## Review the pull request and answer Gate 2

Gate 2 (`Ready to merge`) shows the PR, the acceptance test results and screenshots, and the **hours to log**: the time from your Gate 1 `APPROVE` to this email, rounded to a quarter hour. Reply:

| Reply | Effect |
|---|---|
| `APPROVE` | Squash-merge the tested commit (never twice), log the hours as Completed Work with Remaining Work 0, write the Finish Date and set the type's `resolved` state, then append the optional tracking-issue block (`codeHost.trackingIssue`, previewed in the email). |
| `APPROVE hours=<n>` | The same, logging `<n>` hours instead. |
| `CHANGES <what to change>` | The agent makes the change, reviews and acceptance tests it again, pushes it to the same PR and sends a new Gate 2 (at most `workflow.maxOwnerChanges` times before the ticket is blocked). |

```sh
node dist/main.js reply <work-item-id> APPROVE
node dist/main.js reply <work-item-id> "CHANGES Rename the button to Save"
```

**How the PR is opened.** After a passed acceptance test the orchestrator (not the model):

- pushes the tested commit to the ticket branch at an explicit URL (`codeHost.git.pushUrl`, default `codeHost.clone.url`; a protected remote, the base branch or a protected branch is refused);
- opens the pull request against `codeHost.git.baseBranch`;
- checks that `gh` is still logged in as `owner.githubAccount` before every write.

The branch name, PR title and body, and the squash subject and body come from templates (`codeHost.git.branchPattern` with `slugSeparator`, `codeHost.pullRequest`, `codeHost.merge`; put your repository's conventions in `config.local.json`). If a repository workflow rewrites the PR title or body, the agent sets them again until they stay (`reassertMinutes`, `settleSeconds`) and once more before merging.

**Evidence comment.** Right after the merge, before the hours and the resolved state are written, the agent posts one comment on the work item with the acceptance test evidence: the PR, the HEAD tested, the verdict, the criteria table, the criteria to check by hand, the non-blocking issues and the kept screenshots, uploaded as work item attachments and shown inline under their criterion.

- It is tried once: a failure is logged (`evidence.comment-failed`) and never holds back the resolution.
- In sandbox mode the comment and the uploads (names and sizes) are only recorded locally.
- Its fixed text follows the board's language (`language.work`: English or Spanish, English for any other language).

## Run implement and fix live for a limited trial

**A time-boxed, accepted risk.** For a short supervised trial the owner can let live mode run implement and fix (and the app under acceptance test, which runs what they wrote) as the owner's own user, before design open item 28 is done. Add to `agent` in `config.local.json` (it is left out of `config.example.json` on purpose):

```json
"unisolatedShell": { "acceptedRisk": true, "until": "2026-12-16" }
```

**Rules:**

- `acceptedRisk` must be literally `true`, and `until` a real date at most 14 days after the day the config is loaded; a longer window stops the agent at startup.
- The exception lasts to the end of `until` in `timezone` and is checked each time such a run starts.
- After it, the runs are refused again (the ticket is blocked at step `shell-isolation`, the message naming the end date). `RETRY` goes on once you set `"sandbox": true` or a new `until` and restart the agent (the config is read at startup).

**The risk:** the model run then executes as you. A prompt-injected model (ticket text is untrusted) that sets out to can read what your user can read, your credentials included, bring back your credential helper and push to an explicit URL. The guard hook, the clone comparison, the scrubbed environment and the invalid push URL all stay on, but they stop accidents, not that.

**While it is active:**

- `start` logs `security.unisolated-shell` and puts `unisolatedShellUntil` on `orchestrator.mode`;
- the startup notice says so in one sentence;
- `check` and `status` print it;
- every gated run logs `security.unisolated-shell-in-use`.

It is an exception, not a fix: item 28 remains required before live mode runs unattended. Remove the key when the trial ends.

## Check the heartbeat from another machine

Read the heartbeat with your own `gh` (read only):

```sh
node scripts/heartbeat-status.mjs --repo <owner>/<status-repo> --path status/<owner-hash>.json
```

| Exit code | Meaning |
|---|---|
| 0 | running |
| 1 | stale |
| 2 | halted or stopped |
| 3 | unreadable |

The default path uses the same `<owner-hash>` as the `data/` directory on the runner. To enable the heartbeat, see [setup step 4](setup.md#4-optional-set-up-the-heartbeat).

## How model runs are confined (reference)

Reference for what the agent touches and how it confines model runs. The full reasoning is in the design's [Security and permissions](design.md#security-and-permissions) and [Shell runs: layered isolation](design.md#shell-runs-layered-isolation).

### The agent's own clone

The analysis reads the agent's **own** clone under `workspace/<owner-hash>/clone`, fetched and checked out at `<codeHost.git.remote>/<baseBranch>` before every analysis.

- Set `codeHost.git.remote` and `codeHost.clone.url`; `codeHost.clone.reference` may point at your existing clone to save bandwidth (it is only read).
- Your own checkout is never switched, fetched into or given worktrees.
- `codeHost.clone.url` must not carry credentials; use the system credential manager.

### Analyze and review runs

These runs:

- read only their working directory;
- are denied every file tool on `data/`, the config file and your credentials (`~/.ssh`, `~/.claude`, `~/.config/gh`, git, cloud CLI, netrc and npm credentials);
- get no shell;
- are killed with their whole process tree after `agent.runTimeoutMinutes`.

### Implement and fix runs

After `APPROVE` the agent implements the ticket on its own branch (`codeHost.git.branchPattern`, e.g. `reqs/{id}_{slug}`) in a worktree under `workspace/<owner-hash>/worktrees/<id>`, made from its clone at the current `<remote>/<baseBranch>`. The implement and fix runs get a shell (Bash) to build, run tests and commit, confined in layers:

1. **No push path.** The push URL of the agent's clone is invalid and model runs have no credential helper and no tokens, which stops accidental and plain pushes (not a model that resets its own environment and pushes to an explicit URL).
2. **Guard hook.** `hooks/pretooluse-guard.mjs` denies pushes, `gh`, network tools, git config/remote/worktree changes, branch switches and any mention of `data/`, the config or your credentials.
3. **Clone comparison.** The orchestrator compares the clone (refs, checkout, whole local git config) with its last trusted state before and after each run and around the test commands. A difference blocks the ticket at once, and `RETRY` re-syncs and compares again, so a tampered clone never becomes the baseline.

Package managers (`npm install`, `pip install`) are allowed, so the network is reachable from these runs. The hook is a best-effort second layer, not a sandbox: see the design's Security and permissions.

Because neither layer stops a hostile model, implement and fix run only with `"sandbox": true` until model runs execute as a separate OS user (design open item 28). With `"sandbox": false` the ticket is blocked at the implement step (but see [the time-boxed exception](#run-implement-and-fix-live-for-a-limited-trial)).

Implement and fix runs are bounded by `agent.implementTimeoutMinutes` (default 90). Commits carry no AI attribution trailer.

### Test, review and fix loop

1. The orchestrator runs `stack.testCommands` in the worktree (each bounded by `workflow.testTimeoutMinutes`, through `cmd.exe` on Windows, never PowerShell).
2. A read-only review run reads the diff and the test results.
3. Findings at or above `workflow.reviewBlockingSeverity` (default `major`) or a failing test go to a fix run, then another review, at most `workflow.maxReviewRounds` times before the ticket is blocked (`RETRY` grants another round budget).
4. A clean review moves the ticket to `SMOKE_TESTING` and starts the [acceptance test](#prepare-the-acceptance-test); there is no separate "Review clean" notice.
5. A failed acceptance test goes to a fix run with the failed criteria, then a review, then another acceptance test, at most `workflow.maxFixCycles` times before the ticket is blocked.
6. A passed one goes on to the [pull request](#review-the-pull-request-and-answer-gate-2); its results reach you in Gate 2.

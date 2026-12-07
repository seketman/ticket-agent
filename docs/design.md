# Ticket Agent — Design

An always-on agent that works the Azure DevOps tickets assigned to one developer (the **owner**). It covers the whole routine: analyze, estimate, implement, review, smoke test, PR, merge, resolve and log hours. The owner approves at two gates by email. The agent runs on a Windows 11 laptop during a configured run window (e.g. weekdays 08:00–19:00).

> **Status:** draft v0.4 (M1 in sandbox mode with a local mailbox). The checks under [Verified on the runner laptop](#verified-on-the-runner-laptop) were done by hand. Everything listed under [Open items](#open-items) is still unverified.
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
  artifacts/<ticket-id>/   # smoke-test screenshots, run outputs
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
      "branchPattern": "reqs/{id}_{slug}"
    }
  },
  "mailbox": {                                      // "local" (files under data/, `reply` command) or, once consented, "graph":
    "adapter": "local",                             // { "adapter": "graph", "tenantId", "appId", "subjectPrefix", "auth": { "secretRef" } }
    "subjectPrefix": "[Ticket Agent]"
  },
  "agent": { "command": "claude", "runTimeoutMinutes": 30, "loginWarnDays": 3 },   // command: "claude" or a full path (on the runner: the full path of claude.exe); optional "model"
  "design": { "adapter": "figma-mcp" },
  "app": {
    "workdir": "<path>",
    "start": [{ "name": "<backend>", "cmd": "<start command>", "healthUrl": "https://localhost:<port>/<health>" },
              { "name": "<frontend>", "cmd": "<start command>", "healthUrl": "https://localhost:<port>" }],
    "smoke": { "baseUrl": "https://localhost:<port>", "chromeProfile": "<profile-dir>" }
  },
  "stack": {
    "summary": "<backend> + <frontend>",            // injected into analyze/implement prompts
    "testCommands": ["<test command>"]              // run by the review phase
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
    "maxReviewRounds": 5, "maxFixCycles": 3, "maxOwnerChanges": 5, "worktreeRetentionDays": 7,   // reserved for M2+, still accepted
    "maxTurns": { "analyze": 40, "implement": 120, "review": 40, "smoke": 60, "pr": 20 }
  }
}
```

Secrets are never in config, only `secretRef` pointers. On the runner they are `dpapi:<name>`, resolved through Windows DPAPI and stored with `ticket-agent secret set <name>` under `data/<owner-hash>/secrets/`. For development on macOS, `env:<VAR>` reads an environment variable instead.

DPAPI is called in-process through the `@primno/dpapi` native addon (N-API prebuilds calling `CryptProtectData` / `CryptUnprotectData`, CurrentUser scope), not through a child process. The first version spawned PowerShell for this, and the runner's endpoint protection blocks PowerShell launched from a Node script, so `secret set` and secret resolution could not run. Each `<name>.dpapi` file holds the raw DPAPI blob. The optional entropy is `ticket-agent/v1/<name>`, so a blob copied under another name does not decrypt; it is derived from public values and is not a defence against another process of the same Windows user (open item 12). A file that does not decrypt is reported with a request to re-run `secret set <name>`. `secret set` reads the value back through the same backend before it reports success.

Startup validation fails fast and lists every problem: schema errors, values in the fields the agent uses (the M0 ones, plus `codeHost.clone` and `codeHost.git.remote`) that are still `<placeholders>` (the `heartbeat` values too, once `heartbeat.enabled` is true), and `workItems.fields` reference names that don't exist in the project (checked against the DevOps fields API; a missing name stops startup, because later milestones write to those fields).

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
- **Waiting states:** `AWAITING_ESTIMATE`, `AWAITING_MERGE`, `BLOCKED`.
- **Working states:** every other state.

```
NEW ─► ANALYZING ─► AWAITING_ESTIMATE ─┬─ answers ──► ANALYZING
                                       ├─ REJECT ───► REJECTED
                                       └─ APPROVE
                                             ▼
        ┌──────────────────────────── IMPLEMENTING
        │                                   ▼
        │   ┌──────────────► REVIEWING ──clean──► SMOKE_TESTING ──pass──► OPENING_PR ─► AWAITING_MERGE
        │   │                   │ findings            │ issues                               │
        │   │                   ▼                     ▼                                       ├─ CHANGES ─► FIXING
        │   └────────────── FIXING ◄──────────────────┘                                       └─ APPROVE
        │                                                                                          ▼
        │                                                                       MERGING ─► RESOLVED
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
| `AWAITING_ESTIMATE → IMPLEMENTING` | `APPROVE` | Ticket → **Active**; range → `reserved`; write Original Estimate + Start/Finish; create the worktree and branch from the base branch |
| `IMPLEMENTING → REVIEWING` | Implement run finished | Commits on the ticket branch |
| `REVIEWING → FIXING` | Review returned findings | Review-round counter +1 |
| `FIXING → REVIEWING` | Fix run finished | — |
| `REVIEWING → SMOKE_TESTING` | Review returned no findings | Review-round counter reset |
| `SMOKE_TESTING → FIXING` | Smoke test found issues | Fix-cycle counter +1 |
| `SMOKE_TESTING → OPENING_PR` | Smoke test passed | Screenshots saved under `artifacts/` |
| `OPENING_PR → AWAITING_MERGE` | PR created, or on re-entry the existing PR updated by pushing to its branch | Gate 2 email sent with the recomputed range |
| `AWAITING_MERGE → FIXING` | `CHANGES <text>` | Owner-change counter +1 (limited by `maxOwnerChanges`, not by `maxFixCycles`) |
| `AWAITING_MERGE → MERGING` | `APPROVE` (optionally `hours=<n>`, `slot=...`) | If hours or slot changed: recompute the range and re-pack before merging. An overlap with another fixed range never blocks the merge: the computed range is logged and the overlap is emailed to the owner. |
| `MERGING → RESOLVED` | Merge succeeded and the ticket was updated | Ticket → **Resolved**; Completed Work = raw hours; Remaining Work = 0; final Finish Date; range → `logged`; worktree removed |
| Any non-terminal state except `BLOCKED` → `BLOCKED` | Run error, more than `maxReviewRounds` review rounds, more than `maxFixCycles` fix cycles (smoke failures only), a `CHANGES` reply beyond `maxOwnerChanges` (from `AWAITING_MERGE`), auth expired, reassigned during `MERGING` | Email the owner with the reason; nothing is released; the previous state and failed step are recorded |
| `BLOCKED → <previous>` | Owner replies `RETRY` to the block email | Back to the state it was blocked in, failure cleared, and the event that failed is enqueued again (source `retry`, id `<ticket>:<block nonce>`, so dedupe never swallows a second `RETRY`). The block gate leaves the ticket's other gates open, so a replayed reply to them still validates. |
| Any non-terminal state except `MERGING` and `BLOCKED` → `REASSIGNED` | Owner check failed: the ticket is no longer assigned to the owner | Range released, re-pack; worktree kept `workflow.worktreeRetentionDays` days; email the owner; terminal |

**In M1.** A ticket is blocked when its event fails on the last attempt (step `analyze`, or the event kind, e.g. `gate-reply` when a tracker write at `APPROVE` keeps failing) or is dead-lettered (step `dead-letter`). A failed sync of the agent's clone does not block during the first day of an outage: it pauses the worker instead (see Analyze); after that it blocks with step `sync-repo`. An event that fails its last attempt (or is dead-lettered) on a ticket that is already `BLOCKED`, is terminal, or is unknown is **abandoned**: the owner gets an `Event abandoned` notice and the log has `event.abandoned`, but no new `RETRY` gate opens (the existing block gate, if any, still works). Blocking opens a `block` gate: an email whose subject carries the gate token, so `RETRY` is validated like any reply (`ticket-agent reply <id> RETRY` with the local mailbox). A block email that fails to send is sent again on the next tick. A valid reply the ticket cannot take now (e.g. `APPROVE` while `BLOCKED`) is answered with a notice saying it was not applied and why.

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
| Implement | Approved analysis, the owner's answers, `stack.summary` | Commits on the ticket branch |
| Review | Diff against `codeHost.git.baseBranch`, results of `stack.testCommands` | `{findings[]}` from reviewer subagents |
| Fix | Findings, smoke issues or Gate 2 `CHANGES` text | Commits |
| Smoke test | App started by `AppRunner` on the ticket branch | `{passed, issues[], screenshots[]}` |
| Open PR | Branch, analysis, review summary | PR URL (the model may create the PR, never merge it) |

Common flags: `--output-format json --permission-mode dontAsk --allowedTools <rules> --disallowedTools <tools> --setting-sources "" --settings <deny rules> --strict-mcp-config --max-turns <workflow.maxTurns.phase>`, the prompt on stdin, and `--json-schema` for phases with a structured result. Smoke-test runs add `--chrome`.

**Model runs read only their working directory.** Ticket text is untrusted (prompt injection), and the model's output reaches gate emails, so every run is confined:

- File tools are never allowed bare. Each one is passed as `Tool(//<abs cwd>/**)` (e.g. `Read(//Users/x/ws/clone/**)`; on Windows `Read(//c/ws/clone/**)`), one argv element per rule, with symlinks in the cwd resolved. Anything outside the cwd is denied by `dontAsk`.
- `--setting-sources ""`: no user, project or local settings are loaded. User settings can pre-allow reads anywhere (e.g. `Read(//Users/<me>/**)`, `additionalDirectories`), and the project's settings come from the untrusted repo. Only `--settings` and managed policy apply.
- Every run, whatever the phase, disallows `Bash`, `PowerShell`, `WebFetch` and `WebSearch` (also with a specifier), and gets deny rules for `Read`, `Edit`, `Write`, `Grep` and `Glob` on the whole `data/` directory, the config file, and the runner user's credentials: `~/.ssh`, `~/.claude`, `~/.config/gh`, `~/.config/git`, `~/.git-credentials`, `~/.gitconfig`, `~/.aws`, `~/.azure`, `~/.netrc`, `~/.npmrc`, and on Windows also `~/_netrc`, `%APPDATA%\GitHub CLI` and `%USERPROFILE%\.claude`. The run's cwd may not contain characters that change what a rule matches: `,`, `(`, `)`, newlines, and the glob characters `* ? [ ] { }`. They are derived from the home directory and the environment, never a hard-coded user, and hold even if a later phase widens its allow rules.
- A run is bounded by `agent.runTimeoutMinutes`. On timeout the whole process tree is killed (Windows: `taskkill /PID <pid> /T /F`, spawned directly, never through a shell or PowerShell; POSIX: the run's process group) and the failure says "timed out after N min". The result subtype (e.g. `error_max_turns`) and `timedOut` go to the run record, the log and the error. Every started run is recorded as finished, even when the runner itself throws. Model stderr reaches errors and emails only as a short redacted excerpt.
- A run whose working directory overlaps `data/` or the config, or whose path contains a comma, parenthesis, newline or glob character, is refused before anything is spawned.

Verified live on macOS with real `claude -p` runs and canary files. With bare `Read,Grep,Glob` and the user's settings loaded, the model read canaries in a sibling directory and in `$HOME`. With cwd-scoped rules and `--setting-sources ""`, Read, Grep and Glob were refused for both canaries and for `data/`, while Read, Grep and Glob inside the cwd still worked, including in a cwd with a space.

**Analyze (M1).** Tools `Read`, `Grep`, `Glob` only; working directory the agent's own clone, freshly synced to `<remote>/<baseBranch>` (the prompt names the commit). The workflow refuses to start without `codeHost.git.remote` and `codeHost.clone.url`. A failed sync fails the event with step `sync-repo`, before any model run, and is treated as an outage of the code host, not a failure of the event: the event gets its attempt back and is held, and for 1, 5, 15, then 60 minutes after each consecutive failed sync the worker claims only events that need no git (gate replies, and `RETRY` re-enqueues of gate replies; an `answers` reply that does reach a sync and fails is just postponed again). Meanwhile it logs `worker.paused` with reason `repo-unavailable` and the heartbeat shows it; when the pause passes it logs `worker.resumed` and tries the sync again. The outage ends (`worker.repo-available`) once a sync works, or once no event waits for a sync any more (each was completed without reaching one, e.g. after a reassignment, failed for another reason, was blocked or was dead-lettered), so a later outage starts afresh. The owner gets a notice once the outage passes an hour, then once a day while it lasts. After a day (`repoOutageGiveUpMs`) the refunds stop: a permanent cause (wrong base branch, revoked credential) must not loop, so each event fails normally, burning attempts, and on its last attempt its ticket goes to `BLOCKED` with step `sync-repo`, behind a `RETRY` gate. A failed or malformed run (checked against the schema) fails the event; on the last attempt the ticket goes to `BLOCKED` with step `analyze` and the owner gets a block email. Answers at Gate 1 resume the same session (`--resume`). Each round (a new ticket, an answer round) clears the stored analysis when it starts; a replay that finds this round's analysis stored but no gate opened reuses it instead of paying for another run. While the Claude login has a problem (not logged in, expired, not claude.ai, unreadable), the worker claims no event, so nothing burns attempts; it logs `worker.paused` once and resumes by itself.

## Security and permissions

| Risk | Control |
|---|---|
| Model pushes to or merges protected branches | A `PreToolUse` hook denies `git push` to any branch in `codeHost.git.protectedBranches`, `gh pr merge` and force-push. Merging is orchestrator-only. |
| Model changes ticket state or hours | The DevOps MCP is read-only for the model. Writes go through orchestrator code. |
| Code pushed to the downstream mirror (and its pipeline) | `codeHost.git.protectedRemotes`: the `PreToolUse` hook (M2) and the orchestrator refuse any push to those remotes, whatever the branch. Config validation refuses a `codeHost.git.remote` listed there. |
| Agent disturbs the owner's own checkout | The agent never switches branches in, fetches into, writes to, or adds worktrees to the owner's clone; it works in its own clone under `workspace/`, using the owner's clone at most as a read-only `--reference`. |
| Model reads DPAPI blobs, the state database or config | Deny rules for every file tool on `data/**` and the config file (passed with `--settings`), no shell tool, and a working directory that may not overlap them. Verified on macOS with a canary file: `Read` and `Grep` were both refused. |
| Model reads anything else on the machine (SSH keys, Claude credentials, git config, other repos) after a prompt injection in ticket text | File tools allowed only as `Tool(//<cwd>/**)` under `dontAsk`, and no inherited settings (`--setting-sources ""`). Explicit deny rules on the credential locations on top. See [Phases](#phases-each-one-is-a-claude--p-run). Verified on macOS with canaries in a sibling directory and in `$HOME`. |
| Tokens leaking through a clone URL or tool output | `codeHost.clone.url` with credentials is refused. git and model output reach errors, logs, `last_error` and emails only as short excerpts; every log line and excerpt scrubs `scheme://user:token@` and registered secrets. `status` strips control characters from tracker text. |
| Browser reaches real environments with the owner's sessions | Dedicated Chrome profile for the agent; extension allowed only on `localhost`. |
| Runs with admin rights | Runs as the owner's normal Windows user, never elevated. |
| Agent acting on another person's tickets | [Owner identity](#owner-identity) checks. |
| Gate email read as its own approval, or a spoofed approval | [Reply validation](#reply-validation). |
| Secrets in plain text | DevOps, Graph and heartbeat tokens stored with Windows DPAPI. No `ANTHROPIC_API_KEY` in the environment, because it would override the claude.ai login and disable Chrome. |
| Client data leaking into this repo | Real values only in git-ignored `config.local.json` and `/data/`. Pre-commit, commit-msg and pre-push hooks (installed by `npm install`, unless `--ignore-scripts` or an existing `core.hooksPath`; then `npm run hooks:install`) reject the terms in `forbiddenTerms`, read from `config.local.json`, ignoring case and separators, in content, paths, messages, ref names and author/committer identities. Binary files they can't scan are rejected unless `forbiddenTermsBinaryAllow` lists them. `check` and `start` warn (`hooks.not-installed`) while the hooks are inactive. |
| Runaway loops | `workflow.maxTurns` per phase, `workflow.maxReviewRounds`, `workflow.maxFixCycles`, `workflow.maxOwnerChanges`, then `BLOCKED`. |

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
| Shutdown | `stop()` stops the poller and the worker. The worker waits for the event in progress at most 2 minutes; past that bound every child it started (model run, git, `auth status`) is killed as a tree (each runner carries an `AbortSignal`; `taskkill /T /F` on Windows, the process group elsewhere) and the event is neither completed nor failed (`event.abandoned-at-stop`): it is postponed with its attempt given back, so restarts during a long phase never burn attempts (if the database is already closing, its lease, or `releaseClaims` at the next start, hands it out again), and handlers are idempotent. A run whose kill did not make the process exit settles after a short grace period flagged `killFailed`: the model run's error and record say so and the log has `run.kill-failed` (the git equivalent is `clone.kill-failed`), so an orphan is visible. An `auth status` check aborted by shutdown changes nothing: no retry, no status change, no notice. Then the heartbeat publishes `stopped`, the database closes and the lock is freed. A startup that fails after the poller or worker started stops them before closing the database. |
| Runner liveness | The [heartbeat](#heartbeat) rewrites a status file every `heartbeat.intervalSeconds`; the owner reads it from another machine with `scripts/heartbeat-status.mjs`. A stale file is how an absence shows up, since a dead process cannot report one. |
| End of the run window | No new phase starts after `schedule.noNewPhaseAfter`. A phase already running may finish past `schedule.runWindow.end`, bounded by its `maxTurns`; it is never killed mid-turn. Work resumes the next run day from the stored `session_id`. |
| Local certificates | Trusted local dev certificates (e.g. mkcert), already accepted by Kaspersky on the runner. |
| Worktree cleanup | Removed on `RESOLVED`; kept `workflow.worktreeRetentionDays` days on `REASSIGNED`. |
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

## Open items

| # | Item | Blocks |
|---|---|---|
| 1 | Mailbox: **user consent is blocked**; the tenant uses the admin consent workflow. Tested 2026-12-07 with a device-code login to the Microsoft Graph Command Line Tools public client (`Mail.Read Mail.Send offline_access User.Read`): it asked for a justification for admin approval. A request for that client was submitted 2026-12-07 and expires 2027-01-06. If approved, the Graph adapter can use that client id; until then the local mailbox stands in. | Graph adapter |
| 4 | PR template and conventions in the project repo | M4 |
| 5 | Commands to run back end + front end locally (ports, seed data, test user) | M3 |
| 6 | Figma access from `-p`: claude.ai connector vs Figma MCP with `claude mcp login` | M1 |
| 7 | Hours logged = estimate unless overridden at Gate 2 (`hours=<n>`). Confirm. | M4 |
| 8 | Confirm Active is set at implementation start (after Gate 1) | M1 |
| 10 | Should the planner also avoid meetings in the owner's Outlook calendar? Needs `Calendars.Read`. | Later |
| 11 | Check which headers Graph returns on self-sent mail inside the tenant, to finalize reply validation rule 3 | M1 |
| 12 | Mostly done: model runs read only their working directory (cwd-scoped allow rules, `dontAsk`, no inherited settings), get deny rules on `data/**` and the config, no shell, and a working directory that may not overlap them (see [Phases](#phases-each-one-is-a-claude--p-run)); verified on macOS. Still to verify **on the runner**: the Windows form of the rule paths (`//c/...`), with the same canary test (inside the clone readable; `data/`, a sibling directory and the user profile refused). The explicit credential deny rules (and the `Grep`/`Glob` deny forms) are unit-tested only; verify them live on both platforms with a canary under `~/.ssh`-like paths. Add to the same canary test: (a) a symlink committed inside the clone that points to a canary outside it must be refused; (b) confirm that `--setting-sources ""` (an empty argv element) is accepted and honored by the CLI version installed on the Windows runner. A DPAPI blob still decrypts for any other process of the same Windows user. | M1 on the runner |
| 13 | Re-verify the `gh` identity (`gh api user` = `owner.githubAccount`) immediately before every code-host write (push, PR, merge), not only at startup: the active account can change while the orchestrator runs. | M2 |
| 20 | Planner: re-pack, pins read back from the tracker, `slot=` and the overlap email (see [Time-slot planner](#time-slot-planner)). | M1 follow-up |
| 21 | Locale files (`locales/<lang>.json`): keywords exist in code for `en` and `es`; email templates are English only. | M1 follow-up |
| 23 | Live mode needs a PAT with **Work Items: Read & write**; the runner has a read-only one. Sandbox needs no change. | Live M1 |
| 24 | Daily "running" notice at `schedule.runWindow.start` on each run day (today `startupEmail` sends one per process start); `startupGraceMinutes` is reserved for it. | M5 |
| 25 | Graph adapter: before re-sending a gate whose send was not recorded (crash between send and mark), search Sent Items for the gate token and record that email instead, so a reply to the first copy is not lost. | Graph adapter |

## Milestones

| # | Delivers | Done when |
|---|---|---|
| M0 | Orchestrator skeleton, ports + first adapters, config schema and split, forbidden-terms pre-commit hook, SQLite inbox, work-item poller (read-only), DevOps and `gh` identity checks, Task Scheduler setup, outbound heartbeat | A new assignment appears in the inbox within `polling.intervalSeconds` |
| M1 | Sandbox mode, local mailbox (Graph + `/me` once consented), the agent's own clone, analyze phase at the base branch, Claude login check, time-slot planner (allocation; re-pack, pins and `slot=` pending), Gate 1 email, reply validation, `APPROVE`/`REJECT`/answers handling, first ticket writes (Active, Original Estimate, Start/Finish), `REASSIGNED`, startup notice, inbox hardening, 429 handling (Retry-After capped at 1 h), `BLOCKED` + `RETRY` gate, dead letters reported | Approving a real estimate sets the ticket Active with a non-overlapping range (in sandbox: recorded); answers trigger re-analysis |
| M2 | Worktrees from the agent's clone under `workspace/`, implement + review/fix loop, protective hooks (protected branches **and remotes**), `BLOCKED`/`RETRY` for the new phases (the mechanism ships in M1) | A real ticket reaches a clean review |
| M3 | Smoke-test phase in Chrome (dedicated profile) | Screenshots saved under `artifacts/` for a real ticket |
| M4 | PR, Gate 2, idempotent merge, Resolved, hours and range logging | One ticket end-to-end with only two approvals |
| M5 | Hardening: auth-expiry alert, daily digest, reboot recovery, metrics | One week unattended with no silent failure |

# Ticket Agent — Design

An always-on agent that works the Azure DevOps tickets assigned to one developer (the **owner**). It covers the whole routine: analyze, estimate, implement, review, smoke test, PR, merge, resolve and log hours. The owner approves at two gates by email. The agent runs on a Windows 11 laptop during a configured run window (e.g. weekdays 08:00–19:00).

> **Status:** draft v0.3. The checks under [Verified on the runner laptop](#verified-on-the-runner-laptop) were done by hand. Everything listed under [Open items](#open-items) is still unverified.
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
| **Durable inbox for events** | Every trigger becomes a row in the inbox table, deduped by source id, so no event is lost. Delivery is at-least-once: a worker leases an event and marks it complete once its effects are durable; an event left incomplete by a crash is handed out again (lease expiry, or at startup under the owner lock). Handlers are idempotent, keyed by the event's source id, so a replay never does the work twice. |
| **Least privilege** | Native Windows has no sandbox. Explicit tool allowlists, hooks and a dedicated Chrome profile set the limits. |
| **Start quiet** | The agent emails only for: gates, blocks and errors, reassignments, pinned-range overlaps, auth expiry warnings, the daily startup email and the daily digest. |
| **Client-agnostic code** | Client-specific values live in git-ignored config, never in code, docs, commits or committed prompts. |
| **Ports and adapters** | The core only knows six interfaces (work items, code host, mailbox, design source, app runner, notifier). Azure DevOps, GitHub, Microsoft 365 and Figma are adapters chosen by config, so the agent can be reused in other environments by swapping adapters and profiles. |
| **Owner-bound** | The config declares the owner, and every credential must prove it. An install never reads, changes or logs time on anyone else's tickets. See [Owner identity](#owner-identity). |
| **Deterministic scheduling** | The model estimates hours; code assigns ranges from one ledger. The planner never creates an overlap. See [Time-slot planner](#time-slot-planner). |

## Context: branches and environments (first profile)

In the first profile, every ticket branch starts from the project repo's `develop` and merges back into it. Other people and pipelines promote code to the downstream environments, outside this agent's scope.

| Branch | Feeds |
|---|---|
| `develop` | A downstream mirror of `develop` → DEV environment |
| `qa` | QA environment |
| `main` | Production |

The agent only touches ticket branches and merges PRs into the base branch. It never pushes to a branch in `codeHost.git.protectedBranches`.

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
| State store | SQLite (`node:sqlite`) at `data/<owner-hash>/state.db`. Tables: `inbox`, `tickets`, `runs`, `approvals`, `time_slots`. |
| Configuration | `config.example.json` (committed, placeholders only) and `config.local.json` (git-ignored, real values). Validated at startup against a schema. See [Configuration and adapters](#configuration-and-adapters). |
| Time-slot planner | Deterministic module over the `time_slots` table. |
| Scheduling | Task Scheduler starts the orchestrator at logon. The orchestrator enforces `schedule.runWindow` itself. |
| Deployment | `git pull` from the private repo and restart. No inbound ports. |
| Monitoring | Outbound email (startup, gates, errors, digest at `schedule.digestAt`) plus JSONL logs per ticket. Read them over RDP when needed. Liveness: the outbound [heartbeat](#heartbeat) status file. |

### Storage layout (all git-ignored under `/data/`)

```
data/<owner-hash>/
  state.db                 # inbox, tickets, runs, approvals, time_slots
  worktrees/<ticket-id>/   # one git worktree per ticket
  logs/<ticket-id>.jsonl   # one line per run: cost, turns, denials, result
  artifacts/<ticket-id>/   # smoke-test screenshots, run outputs
```

## Configuration and adapters

The core depends on ports; config picks one adapter per port. To reuse the agent in another environment, write a new profile, and write a new adapter only where the tool changes.

| Port | Responsibility | First adapter | Possible later adapters |
|---|---|---|---|
| `WorkItemTracker` | Find assigned tickets, read ticket + user story + attachments, set state, log hours and range, comment | Azure DevOps (REST + official MCP for model reads) | Jira, GitHub Issues |
| `CodeHost` | Clone, branch, open PR, merge PR, read PR status | GitHub (`gh`) | Azure Repos, GitLab |
| `ApprovalMailbox` | Send gate emails, read and verify replies, search related threads | Microsoft Graph | Outlook Web via Chrome (plan B), Gmail |
| `DesignSource` | Resolve design links in a ticket to frames and screenshots | Figma MCP | None needed |
| `AppRunner` | Start, health-check and stop the app locally for smoke tests | Command lists from config | Docker Compose |
| `Notifier` | Startup, errors, blocks, auth warnings, daily digest | Same as `ApprovalMailbox` | Teams, Slack |
| `StatusPublisher` | Publish the [heartbeat](#heartbeat) status file | GitHub REST Contents API, own fine-grained PAT | Any outbound store the owner can read |

Model-facing tools (MCP servers) are also generated from config: the orchestrator writes a per-run `--mcp-config` file from the active profile, so no server URL or org name is committed.

### Config shape (`config.example.json`, placeholders)

```jsonc
{
  "profile": "example",
  "forbiddenTerms": ["<client-name>", "<product-name>", "<employer-name>"],   // commit and push hooks reject these; real values only in config.local.json
  "forbiddenTermsBinaryAllow": [],                                             // globs of binary files the hooks may skip (paths still checked)
  "timezone": "<iana-timezone>",                    // e.g. "UTC"; all ranges and slot= values are in this zone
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
    "git": { "baseBranch": "develop", "protectedBranches": ["develop", "qa", "main"], "branchPattern": "feature/{id}-{slug}" }
  },
  "mailbox": {
    "adapter": "graph",
    "tenantId": "<tenant>",
    "appId": "<app-registration-id>",
    "subjectPrefix": "[Ticket Agent]",
    "auth": { "secretRef": "dpapi:graph" }
  },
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
    "startupEmail": true,                           // sent by a timer at runWindow.start on each run day
    "startupGraceMinutes": 15,
    "authCheckAt": "08:05",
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
  "workflow": { "maxReviewRounds": 5, "maxFixCycles": 3, "maxOwnerChanges": 5, "worktreeRetentionDays": 7, "maxTurns": { "analyze": 40, "implement": 120, "review": 40, "smoke": 60, "pr": 20 } }
}
```

Secrets are never in config, only `secretRef` pointers. On the runner they are `dpapi:<name>`, resolved through Windows DPAPI and stored with `ticket-agent secret set <name>` under `data/<owner-hash>/secrets/`. For development on macOS, `env:<VAR>` reads an environment variable instead.

DPAPI is called in-process through the `@primno/dpapi` native addon (N-API prebuilds calling `CryptProtectData` / `CryptUnprotectData`, CurrentUser scope), not through a child process. The first version spawned PowerShell for this, and the runner's endpoint protection blocks PowerShell launched from a Node script, so `secret set` and secret resolution could not run. Each `<name>.dpapi` file holds the raw DPAPI blob. The optional entropy is `ticket-agent/v1/<name>`, so a blob copied under another name does not decrypt; it is derived from public values and is not a defence against another process of the same Windows user (open item 12). A file that does not decrypt is reported with a request to re-run `secret set <name>`. `secret set` reads the value back through the same backend before it reports success.

Startup validation fails fast and lists every problem: schema errors, values in the fields M0 uses that are still `<placeholders>` (the `heartbeat` values too, once `heartbeat.enabled` is true), and `workItems.fields` reference names that don't exist in the project (checked against the DevOps fields API; a missing name stops startup, because later milestones write to those fields).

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
| `owner.email` equals DevOps `connectionData.authenticatedUser` and Graph `/me`; `owner.githubAccount` equals the active `gh` account | At startup and after every token refresh | Refuse to start; log the mismatch |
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
| `BLOCKED → <previous>` | Owner replies `RETRY` to the block email | Working state: resume the stored session at the failed step. Waiting state: re-send that gate's email with a new nonce. |
| Any non-terminal state except `MERGING` and `BLOCKED` → `REASSIGNED` | Owner check failed: the ticket is no longer assigned to the owner | Range released, re-pack; worktree kept `workflow.worktreeRetentionDays` days; email the owner; terminal |

**Inside `MERGING`.** Steps run in order and are idempotent. Each step first checks whether it is already done (PR merged? state already Resolved? hours already logged?). If a step fails after the merge succeeded, the ticket goes to `BLOCKED` with the failed step recorded, and `RETRY` continues from that step. It never merges twice. A reassignment detected here goes to `BLOCKED`, not `REASSIGNED`, because the merge may already be done and the owner must decide.

### Concurrency

- One active `claude -p` run at a time (one worker per inbox).
- A ticket waiting at a gate does not block the worker. The next ticket can be analyzed meanwhile.
- Each ticket gets its own git worktree, so tickets never share a working tree.
- Scaling to N workers means N concurrent runs over the same SQLite store and ledger. Do it only when the owner's approvals stop being the bottleneck.

## Gates and the email protocol

Gate emails go **from the owner's mailbox to itself**.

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

Gate email bodies show reply examples in a quoted, non-parseable form (e.g. `«APPROVE»`). Anything that fails a rule is ignored and logged.

## Phases (each one is a `claude -p` run)

| Phase | Inputs | Output (structured JSON) |
|---|---|---|
| Analyze | Work item + user story, related mailbox threads, project repo code, Figma frames, `stack.summary` | `{estimateHours, approach, questions[], risks[], sources[]}` |
| Implement | Approved analysis, the owner's answers, `stack.summary` | Commits on the ticket branch |
| Review | Diff against `codeHost.git.baseBranch`, results of `stack.testCommands` | `{findings[]}` from reviewer subagents |
| Fix | Findings, smoke issues or Gate 2 `CHANGES` text | Commits |
| Smoke test | App started by `AppRunner` on the ticket branch | `{passed, issues[], screenshots[]}` |
| Open PR | Branch, analysis, review summary | PR URL (the model may create the PR, never merge it) |

Common flags: `--output-format json --permission-mode acceptEdits --allowedTools <per-phase list> --max-turns <workflow.maxTurns.phase>`. Smoke-test runs add `--chrome`.

## Security and permissions

| Risk | Control |
|---|---|
| Model pushes to or merges protected branches | A `PreToolUse` hook denies `git push` to any branch in `codeHost.git.protectedBranches`, `gh pr merge` and force-push. Merging is orchestrator-only. |
| Model changes ticket state or hours | The DevOps MCP is read-only for the model. Writes go through orchestrator code. |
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
| Claude login expiry | `claude auth status --text` at `schedule.authCheckAt` each run day. Email `auth.expiryWarnDays` days before `credential_expires_at`. Renew with `/login` over RDP. |
| Runner setup | Disable sleep and hibernation on the runner (power plan, on AC and battery) at least while `schedule.runWindow` is active: a sleeping host stops polling and kills any run in progress. |
| Reboot or logoff | Task Scheduler restarts the orchestrator at logon. With `schedule.startupEmail`, a timer sends a "running" email at `schedule.runWindow.start` on each run day, whether or not the process restarted. No email by `runWindow.start` + `schedule.startupGraceMinutes` means the runner is down. The agent cannot report its own absence. |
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
| Failures | Never crash or stop the orchestrator. `heartbeat.failed` (warn, with the error kind) once per failure streak, `heartbeat.recovered` when a publish works again. A refused token (401/403, or 404: GitHub hides a private repo the token can't see) backs off exponentially: the next attempt waits `intervalSeconds × 2^failures` (so the first auth failure already waits twice the interval), capped at an hour. Once `stop()` returns, even after its timeout, anything still queued is dropped, so a late `stopped` cannot overwrite a newer process's `running`; a request already on the network may still land. Error messages carry method, path and status only: never a response body or the token. |
| Payload | `schemaVersion`, `state`, `reason` (halted only), `updatedAt`, `startedAt`, `pid`, `app.version`, `node`, `platform`, `poller` (`lastPollAt`, `lastPollOk`, `consecutiveAuthFailures`, `insideRunWindow`, `patExpiresInDays`), `inbox.pendingCount`, `heartbeat.patExpiresInDays`. **No client data:** no work item ids or titles, emails, organization URLs or host names. `reason` comes from a fixed allowlist (today only `pat-expired`), never free text. The default path is `status/<owner-hash>.json`: the hash is an unsalted, truncated SHA-256 of the owner's email, so it keeps the name out of sight of a casual reader, but anyone who guesses the email can confirm it. It is only visible inside the private repo. |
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
- Approval channel: email from the owner's mailbox to itself.
- Liveness: outbound [heartbeat](#heartbeat) to a private GitHub repo with its own fine-grained PAT; no inbound port, no `gh`.
- First start: no baseline. The first poll ingests every New work item already assigned to the owner.

## Open items

| # | Item | Blocks |
|---|---|---|
| 1 | Mailbox IT: can a user consent to `Mail.Read` + `Mail.Send` + `offline_access` for a personal app, or does an admin need to approve it? Plan B is Outlook Web through Chrome. | M1 |
| 3 | Branch naming convention in the project repo | M2 |
| 4 | PR template and conventions in the project repo | M4 |
| 5 | Commands to run back end + front end locally (ports, seed data, test user) | M3 |
| 6 | Figma access from `-p`: claude.ai connector vs Figma MCP with `claude mcp login` | M1 |
| 7 | Hours logged = estimate unless overridden at Gate 2 (`hours=<n>`). Confirm. | M4 |
| 8 | Confirm Active is set at implementation start (after Gate 1) | M1 |
| 9 | Load the holidays list | M1 |
| 10 | Should the planner also avoid meetings in the owner's Outlook calendar? Needs `Calendars.Read`. | Later |
| 11 | Check which headers Graph returns on self-sent mail inside the tenant, to finalize reply validation rule 3 | M1 |
| 12 | DPAPI secrets (`data/<owner-hash>/secrets/`) can be decrypted by any process running as the same Windows user, including a spawned `claude -p`. The per-secret entropy (`ticket-agent/v1/<name>`) only stops blobs being swapped between names; it is derived from public values, so it does not help here. Before the model runs: deny it read access to `data/**/secrets` (and the rest of `data/`), and/or use entropy kept outside the secret file and out of the model's reach. | M1 |
| 13 | Re-verify the `gh` identity (`gh api user` = `owner.githubAccount`) immediately before every code-host write (push, PR, merge), not only at startup: the active account can change while the orchestrator runs. | M2 |
| 14 | Inbox hardening: cap `attempts` per event so a poison event goes to a dead-letter state instead of replaying forever, and make `complete()` check that the caller still holds the lease (claimed_at / lease owner) so an expired claim can't complete an event re-claimed by another worker. | M1 |
| 15 | Poller: on HTTP 429 wait for `Retry-After` (already parsed into `AzureDevOpsHttpError.retryAfterSeconds`) instead of the normal interval. | M1 |
| 16 | The poller enforces `schedule.runWindow` but not `schedule.holidays`. Harmless in M0 (it only reads), but before any phase can act on a ticket, a holiday must count as outside the run window. | M1 |

## Milestones

| # | Delivers | Done when |
|---|---|---|
| M0 | Orchestrator skeleton, ports + first adapters, config schema and split, forbidden-terms pre-commit hook, SQLite inbox, work-item poller (read-only), DevOps and `gh` identity checks, Task Scheduler setup, outbound heartbeat | A new assignment appears in the inbox within `polling.intervalSeconds` |
| M1 | Graph mailbox + `/me` identity check, analyze phase, time-slot planner (allocation, re-pack, pins, `slot=`), Gate 1 email, reply validation, `APPROVE`/`REJECT`/answers handling, first ticket writes (Active, Original Estimate, Start/Finish), `REASSIGNED`, startup email | Approving a real estimate sets the ticket Active with a non-overlapping range; answers trigger re-analysis |
| M2 | Worktrees, implement + review/fix loop, protective hooks, `BLOCKED` emails + `RETRY` | A real ticket reaches a clean review |
| M3 | Smoke-test phase in Chrome (dedicated profile) | Screenshots saved under `artifacts/` for a real ticket |
| M4 | PR, Gate 2, idempotent merge, Resolved, hours and range logging | One ticket end-to-end with only two approvals |
| M5 | Hardening: auth-expiry alert, daily digest, reboot recovery, metrics | One week unattended with no silent failure |

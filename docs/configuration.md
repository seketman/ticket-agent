# Configuration reference

All settings live in `config.local.json`, which is git-ignored; start from `cp config.example.json config.local.json` (see [setup](setup.md)). Client-specific values live only there. The annotated shape is in the design's [Config shape](design.md#config-shape-configexamplejson-placeholders); types and defaults below come from `src/config/schema.ts`.

**Validation.** Startup validation fails fast and lists every problem ([details](design.md#config-shape-configexamplejson-placeholders)).

- Unknown keys fail validation at the top level and in `agent`, `heartbeat`, the local mailbox, `codeHost.clone` and `app`, so a typo such as `"sandbx"` is not ignored. Other sections ignore extra keys.
- A value left as a `<placeholder>` in a field the agent uses is refused.
- Secrets are never in config, only `secretRef` pointers: `dpapi:<name>` (Windows, stored with `secret set <name>`) or `env:<VAR>` (development).

"Required" means the key must be present; a default means it may be left out.

## Top level

| Key | Type | Default / required | Description |
|---|---|---|---|
| `profile` | string | required | Profile name. |
| `forbiddenTerms` | string[] (each ≥ 2 chars) | required, at least one | Terms the commit and push hooks reject; see [Development](../README.md#development). |
| `forbiddenTermsBinaryAllow` | string[] (globs) | optional | Binary files the hooks may skip (their paths are still checked). |
| `timezone` | IANA time zone | required | E.g. `"UTC"`. The run window, the digest time and the dates shown to the owner are in this zone. |
| `sandbox` | boolean | required, no default | `true` records work-item writes locally; `false` sends them. Leaving it out is an error, never live mode. See [Run in sandbox](operations.md#run-in-sandbox-with-the-local-mailbox). |

## `owner`

| Key | Type | Default / required | Description |
|---|---|---|---|
| `owner.email` | email | required | Must match the DevOps and Graph identities. |
| `owner.githubAccount` | GitHub login | required | Must match the active `gh` account. |

## `language`

| Key | Type | Default / required | Description |
|---|---|---|---|
| `language.work` | string | required | E.g. `"en"`. Tickets read; ticket comments, PR text, commit messages written. The evidence comment uses English or Spanish, English for any other language. |
| `language.owner` | string | default: `language.work` | Gate emails, digest, alerts. With `es`, `RETRY base` and `RETRY unverified` are written `REINTENTAR base` and `REINTENTAR unverified`. |
| `language.dateFormat` | string | required | Display only, e.g. `"yyyy-MM-dd HH:mm"`. |

## `workItems`

| Key | Type | Default / required | Description |
|---|---|---|---|
| `workItems.adapter` | `"azure-devops"` | required | |
| `workItems.organizationUrl` | URL | required | `https://dev.azure.com/<org>` or `https://<org>.visualstudio.com`. |
| `workItems.project` | string | required | |
| `workItems.query` | `"assigned-and-new"` | required | A named query, never raw WIQL; code always adds `[System.AssignedTo] = owner.email`. |
| `workItems.states` | `{ new, active, resolved }` | required | The default state of each role; `new` may be a list. See [below](#work-item-types-and-state-roles). |
| `workItems.stateFields` | `{ active?, resolved? }`, each a map of field → token | optional | Fields written in the same update as the role's state. See [below](#state-fields). |
| `workItems.types` | map of type → `{ states?, stateFields? }` | default `{}` | Types with their own workflow (names case-insensitive). |
| `workItems.includeTypes` | string[] | optional | Only these types are ingested; leave out for every type. |
| `workItems.fields.originalEstimate` | field reference | required | E.g. `Microsoft.VSTS.Scheduling.OriginalEstimate`. |
| `workItems.fields.remainingWork` | field reference | required | E.g. `Microsoft.VSTS.Scheduling.RemainingWork`. |
| `workItems.fields.completedWork` | field reference | required | E.g. `Microsoft.VSTS.Scheduling.CompletedWork`. |
| `workItems.fields.startDate` | field reference | required | E.g. `Microsoft.VSTS.Scheduling.StartDate`. |
| `workItems.fields.finishDate` | field reference | required | E.g. `Microsoft.VSTS.Scheduling.FinishDate`. |
| `workItems.auth.method` | `"pat"` | required | See [DevOps authentication](design.md#devops-authentication). |
| `workItems.auth.secretRef` | secret ref | required | `dpapi:azdo` on Windows, `env:AZDO_PAT` on macOS. |
| `workItems.auth.expiresAt` | `yyyy-MM-dd` | required | Set by hand: the PAT expiry date shown when you created it. |

Field reference names are verified at startup against the process fields API; a name that doesn't exist stops startup.

### Work item types and state roles

Work item states are set by role:

| Role | Meaning |
|---|---|
| `new` | What the agent picks up; one state name or a list. |
| `active` | Written at Gate 1 `APPROVE`. |
| `resolved` | Written at completion. |

`workItems.states` applies to every type; a type with its own workflow gets its own under `workItems.types`, and `workItems.includeTypes` (optional) limits the types the agent picks up. Type names are case-insensitive. For example:

```json
"states": { "new": "New", "active": "Active", "resolved": "Resolved" },
"types": {
  "Bug": { "states": { "new": "Backlog", "active": "Approved", "resolved": "Done" } }
},
"includeTypes": ["Task", "Bug"]
```

Leave `types` empty and `includeTypes` out to keep one workflow for every type.

**When they apply.** `includeTypes` applies when items are picked up and the per-type states when they are written. Narrowing `includeTypes` does not stop tickets already picked up, and each write (and the state named in a gate email) uses the item's type at that moment. See the design's [Work item types and state roles](design.md#work-item-types-and-state-roles).

### State fields

Some trackers refuse a state change until a field is filled (for example a due date required when a bug is resolved). `stateFields` names fields to write **in the same update** as a role's state, always, overwriting any value. Values are tokens, not literals:

| Token | Role | Value |
|---|---|---|
| `{approvalDate}` | `active` | The Start Date written with the same approval (the reply's receipt time; the current time in the rare case it is out of range). |
| `{mergeDate}` | `resolved` | When the agent recorded the merge, kept for retries. Usually right after its merge call; for a PR found already merged (or merged despite an error) it is when the agent read it, which can be later than the real merge. |

Both are ISO 8601 UTC, written like the Start and Finish Dates. `workItems.stateFields` applies to every type; `workItems.types.<type>.stateFields` is merged over it, field by field. For example, a bug resolved to `DEV` must carry a due date:

```json
"types": {
  "Bug": {
    "states": { "new": "New", "active": "Active", "resolved": "DEV" },
    "stateFields": { "resolved": { "Microsoft.VSTS.Scheduling.DueDate": "{mergeDate}" } }
  }
}
```

An unknown token, a token of the other role, a literal value, `System.State`, an invalid or case-duplicate field name or more than 20 fields per role stop startup. Field names are not checked against the tracker at startup: a wrong one fails the state write. Gate emails name the fields written with the state.

## `codeHost`

| Key | Type | Default / required | Description |
|---|---|---|---|
| `codeHost.adapter` | `"github"` | required | |
| `codeHost.repo` | `<org>/<repo>` | required | |
| `codeHost.clone.url` | URL without credentials | required by the workflow | The agent's own clone under `workspace/<owner-hash>/clone`. Use the system credential manager, never credentials in the URL. |
| `codeHost.clone.reference` | path | optional | An existing clone to borrow objects from; only read. A value left as a placeholder is refused: set it or delete the key. |
| `codeHost.git.remote` | string | required by the workflow | Where ticket branches go and the base branch is read from. Must not be in `protectedRemotes`. |
| `codeHost.git.baseBranch` | string | required | E.g. `develop`. |
| `codeHost.git.protectedBranches` | string[] | required | E.g. `["develop", "qa", "main"]`. |
| `codeHost.git.protectedRemotes` | string[] | default `[]` | Never pushed to, whatever the branch. |
| `codeHost.git.branchPattern` | string | required | E.g. `reqs/{id}_{slug}`. `{id}` required; `{slug}`: ASCII slug of the title, at most 40 chars. |
| `codeHost.git.slugSeparator` | `"-"` or `"_"` | default `"-"` | Between the slug's words. |
| `codeHost.git.pushUrl` | URL without credentials | default `codeHost.clone.url` | Where ticket branches are pushed; never a protected remote. |
| `codeHost.pullRequest.titleTemplate` | template | default `AB#{storyId} - {storyTitle}` | Prefix it as the repository's convention wants. |
| `codeHost.pullRequest.bodyTemplate` | template | default `{storyUrl}\n\n{taskUrl}\n\n{summary}` | |
| `codeHost.pullRequest.reassertMinutes` | integer 0–30 | default 5 | How long to keep re-setting a title/body a repository workflow rewrites. |
| `codeHost.pullRequest.settleSeconds` | integer 0–600 | default 90 | Title and body count as stable once unchanged this long. |
| `codeHost.merge.method` | `"squash"` | default `"squash"` | Squash only. |
| `codeHost.merge.subjectTemplate` | template | default `{prTitle} (#{prNumber})` | Must end with ` (#{prNumber})`. |
| `codeHost.merge.bodyTemplate` | template | default `{commits}` | The branch commits, `* subject` + body each. |
| `codeHost.trackingIssue` | object | optional (absent: off) | A block appended to this issue's body after each merge. |
| `codeHost.trackingIssue.repo` | `<owner>/<name>` | default `codeHost.repo` | |
| `codeHost.trackingIssue.number` | positive integer | required in `trackingIssue` | |
| `codeHost.trackingIssue.template` | template | default `- AB#{storyId} {storyTitle}: {shortSha} (task {taskId}) {summary}\n  - {deployNote}` | A line whose `{deployNote}` is empty is left out. |

**Template placeholders** (an unknown placeholder fails validation):

| Template | Placeholders |
|---|---|
| `pullRequest.*` | `{taskId}` `{taskTitle}` `{taskUrl}` `{storyId}` `{storyTitle}` `{storyUrl}` `{summary}` `{branch}` `{baseBranch}` `{commits}` `{criteria}` |
| `merge.*` | `{prTitle}` `{prNumber}` `{prUrl}` `{taskId}` `{taskTitle}` `{storyId}` `{storyTitle}` `{branch}` `{commits}` |
| `trackingIssue.template` | `{storyId}` `{storyTitle}` `{storyUrl}` `{taskId}` `{taskTitle}` `{taskUrl}` `{summary}` `{shortSha}` `{mergeSha}` `{prNumber}` `{prUrl}` `{deployNote}` `{date}` |

How these are used: [Review the pull request and answer Gate 2](operations.md#review-the-pull-request-and-answer-gate-2).

## `mailbox`

| Key | Type | Default / required | Description |
|---|---|---|---|
| `mailbox.adapter` | `"local"` or `"graph"` | required | `local`: files under `data/`, answered with the `reply` command. `graph` waits on admin consent; with it the workflow stays off and the agent only polls. |
| `mailbox.subjectPrefix` | string | required | E.g. `"[Ticket Agent]"`. |
| `mailbox.tenantId`, `mailbox.appId`, `mailbox.auth.secretRef` | string | `graph` only | Validated for shape only. |

## `agent`

| Key | Type | Default / required | Description |
|---|---|---|---|
| `agent.command` | string | default `"claude"` | `"claude"` or a full path. On the runner: the full path of `claude.exe`; a `.cmd`/`.bat` shim is refused. See [setup step 5](setup.md#5-point-agentcommand-at-claudeexe-runner). |
| `agent.model` | string | optional | Model alias or id passed as `--model`. |
| `agent.runTimeoutMinutes` | integer 1–240 | default 30 | Bounds analyze and review runs. |
| `agent.implementTimeoutMinutes` | integer 1–480 | default 90 | Bounds implement and fix runs. |
| `agent.smokeTimeoutMinutes` | integer 1–240 | default 45 | Bounds the acceptance test run. |
| `agent.loginWarnDays` | integer 0–60 | default 3 | Warn this many days before the Claude login expires. |
| `agent.unisolatedShell` | `{ acceptedRisk: true, until: "yyyy-MM-dd" }` | optional, left out of the example on purpose | The owner's time-boxed exception to open item 28. See [Run implement and fix live for a limited trial](operations.md#run-implement-and-fix-live-for-a-limited-trial). |

## `design`

| Key | Type | Default / required | Description |
|---|---|---|---|
| `design.adapter` | `"figma-mcp"` | required | |

## `app`

Required section. How the acceptance test starts the project app from the ticket's worktree. See [Prepare the acceptance test](operations.md#prepare-the-acceptance-test) and the design's [App runner (M3)](design.md#app-runner-m3).

| Key | Type | Default / required | Description |
|---|---|---|---|
| `app.setup[]` | array | default `[]` | Commands run first, in order (e.g. installing the front end's packages, since a fresh worktree has none); each must exit 0. They get `CI=true`. |
| `app.setup[].name` | `[A-Za-z0-9_-]`, ≤ 40 | required | |
| `app.setup[].cmd` | string | required | |
| `app.setup[].cwd` | relative dir | default `.` | Relative to the worktree, no `..`. |
| `app.setup[].env` | map | default `{}` | See [`env` rules](#env-rules). |
| `app.setup[].timeoutMinutes` | integer 1–120 | default 15 | |
| `app.start[]` | array | required, at least one | The long-running processes, in order (back end before front end), each healthy before the next. Start commands must stay in the foreground: one that launches a server in the background and exits counts as failed. |
| `app.start[].name`, `.cmd`, `.cwd`, `.env` | as in `setup` | | |
| `app.start[].healthUrl` | `http(s)://localhost:<port>/...` | required | Polled until it answers 200–399. |
| `app.start[].startupTimeoutMinutes` | integer 1–60 | default 10 | |
| `app.start[].ports` | integer[] | default `[]` | Optional extra ports to check. |
| `app.smoke.baseUrl` | loopback URL | required | The page the run opens; same origin as one `healthUrl`. |
| `app.smoke.screenshotDirs` | absolute paths | default `[]` | Where the extension saves screenshots. `*` is allowed in the last segment only, e.g. `<%TEMP%>\claude-chrome-screenshots-*`, since it saves to a per-session directory. Empty: no screenshots copied. |

The acceptance test's timeout is `agent.smokeTimeoutMinutes` (default 45).

### `env` rules

`env` maps are passed to the process, with `{worktree}` replaced by the worktree's path. These are refused:

- credential names;
- git variables;
- variables that inject code (`NODE_OPTIONS`, preload, startup-hook and shell-startup variables);
- URLs with a user in them and `password=` settings.

The app's secrets (e.g. its database connection) stay in the app's own local store in your profile, never in this file.

## `stack`

| Key | Type | Default / required | Description |
|---|---|---|---|
| `stack.summary` | string | required | Injected into analyze/implement prompts. |
| `stack.testCommands` | array of string or `{ run, results }` | required | Run by the orchestrator in the worktree before each review (`sh -c` / `cmd.exe /c`, never PowerShell). A string passes on exit 0; an object is judged by new failures against the base commit. See [Handle test suites that already fail](operations.md#handle-test-suites-that-already-fail-on-the-base-branch). |
| `stack.testCommands[].run` | string containing `{results}` | required in an object | |
| `stack.testCommands[].results.format` | `"trx"` or `"junit"` | required in an object | |
| `stack.testPathPatterns` | globs | default: `*.test.*`, `*.spec.*`, `*_test.*`, `test_*.py`, `*Tests.cs`, `*Test.cs`, `**/test/**`, `**/tests/**`, `**/Test/**`, `**/Tests/**`, `**/__tests__/**`, `**/spec/**`, `**/*.Tests/**` | Changed files that count as tests in the ticket metrics. |
| `stack.locExcludePatterns` | globs | default: `package-lock.json`, `yarn.lock`, `pnpm-lock.yaml`, `npm-shrinkwrap.json`, `packages.lock.json` | Left out of the metrics' lines and file count. |

## `polling`

| Key | Type | Default / required | Description |
|---|---|---|---|
| `polling.intervalSeconds` | integer 30–3600 | required | E.g. 300. |

## `schedule`

| Key | Type | Default / required | Description |
|---|---|---|---|
| `schedule.runWindow` | `{ days, start, end }` | required | When the agent runs, e.g. `mon`–`fri`, `08:00`–`19:00`. The orchestrator enforces it itself. |
| `schedule.noNewPhaseAfter` | `HH:mm` | required | E.g. `18:30`. |
| `schedule.startupEmail` | boolean | required | Sent once each time the process starts. |
| `schedule.startupGraceMinutes` | integer ≥ 0 | required | E.g. 15. |
| `schedule.authCheckAt` | `HH:mm` | required | Reserved, still accepted: the Claude login is checked at startup and every 24 h. |
| `schedule.digestAt` | `HH:mm` | required | E.g. `18:55`. |
| `schedule.holidays` | `yyyy-MM-dd`[] | required | |
| `schedule.workDays`, `schedule.workBlocks`, `schedule.slotGranularityMinutes` | | optional | Used only by the retired time-slot planner. |

## `auth`

| Key | Type | Default / required | Description |
|---|---|---|---|
| `auth.expiryWarnDays` | integer ≥ 0 | required | Warn this many days before a token's `expiresAt`. |

## `heartbeat`

Optional; omitted means disabled. Disabled: nothing runs and placeholders are allowed. See [setup step 4](setup.md#4-optional-set-up-the-heartbeat) and the design's [Heartbeat](design.md#heartbeat).

| Key | Type | Default / required | Description |
|---|---|---|---|
| `heartbeat.enabled` | boolean | required in the section | |
| `heartbeat.repo` | `<owner>/<name>` | required when enabled | A **private** GitHub repo that holds only status files. |
| `heartbeat.path` | relative path | default `status/<owner-hash>.json` | No leading `/`, no `..` segments. |
| `heartbeat.intervalSeconds` | integer 60–3600 | default 900 | |
| `heartbeat.auth.secretRef` | secret ref | required when enabled | Fine-grained GitHub PAT; `dpapi:heartbeat` or `env:HEARTBEAT_TOKEN`. |
| `heartbeat.auth.expiresAt` | `yyyy-MM-dd` | required when enabled | Set by hand. |

## `workflow`

| Key | Type | Default / required | Description |
|---|---|---|---|
| `workflow.maxAnswerRounds` | integer 1–10 | default 3 | Gate 1 answer rounds (paid re-analyses) before `APPROVE` or `REJECT` is required. |
| `workflow.maxReviewRounds` | integer ≥ 1 | required | Review rounds with findings (each followed by a fix) before `BLOCKED`. |
| `workflow.maxFixCycles` | integer ≥ 1 | required | Failed acceptance tests (each followed by fix and review) before `BLOCKED`. |
| `workflow.maxOwnerChanges` | integer ≥ 0 | required | `CHANGES` replies at Gate 2 before `BLOCKED` (`RETRY` resets the count). |
| `workflow.worktreeRetentionDays` | integer ≥ 0 | required | Reserved: `REASSIGNED` worktree retention is not built. |
| `workflow.reviewBlockingSeverity` | `blocker` \| `major` \| `minor` \| `nit` | default `major` | Findings at or above it make a review not clean. |
| `workflow.testTimeoutMinutes` | integer 1–240 | default 20 | Bound for each `stack.testCommands` entry. |
| `workflow.calibrationTickets` | integer 0–50 | default 10 | Completed tickets whose metrics the analyze prompt gets (0 disables). |
| `workflow.maxTurns.{analyze,implement,review,smoke,pr}` | integer ≥ 1 each | required | E.g. 40, 120, 40, 60, 20. |

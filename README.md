# Ticket Agent

An always-on agent built on Claude Code that works the tickets assigned to one developer: it analyzes, estimates, implements, reviews, smoke tests, opens the PR, merges, resolves the ticket and logs the hours. The developer approves at two gates by email.

**Status:** milestone M0. The orchestrator starts, proves the owner's identity, and polls Azure DevOps (read-only) for new assignments into a durable SQLite inbox. Nothing is analyzed or written yet.

- Design: [docs/design.md](docs/design.md)
- Tools: Azure DevOps, GitHub, Microsoft 365 (Graph), Figma, Chrome, Claude Code. Each one sits behind an adapter, chosen by config.
- Client-specific values live only in a git-ignored `config.local.json`.

## Requirements

- Node.js 22.13 or later (uses the built-in `node:sqlite`)
- `gh` CLI, logged in as the owner (`gh auth login`)
- An Azure DevOps PAT with **Work Items: Read** (see [DevOps authentication](docs/design.md#devops-authentication))
- Optional, for the [heartbeat](docs/design.md#heartbeat): a private GitHub repo for status files and a fine-grained GitHub PAT limited to it (**Contents: Read and write**, **Metadata: Read**)

## Setup

```sh
npm install                    # also installs the git hooks (core.hooksPath=.githooks, this repo only)
npm run build
cp config.example.json config.local.json
```

Fill in `config.local.json`: every `<placeholder>` in `owner`, `workItems`, `codeHost.repo`, `timezone` and `forbiddenTerms` must be real. Set `workItems.auth.expiresAt` to the PAT expiry date shown when you created it.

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

Startup refuses to run if the config is invalid, the PAT is expired, the DevOps or `gh` identity is not the owner, or a configured field reference name doesn't exist. Logs are JSONL under `data/<owner-hash>/logs/orchestrator.jsonl` (`TICKET_AGENT_LOG_LEVEL=debug` for poll details). State is in `data/<owner-hash>/state.db`.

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

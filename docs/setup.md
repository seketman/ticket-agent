# Set up the runner

First-time setup, in order. Check the [requirements](../README.md#requirements) first. Every config key named here is described in [configuration.md](configuration.md); day-to-day tasks are in [operations.md](operations.md).

## 1. Install and build

```sh
npm install                    # also installs the git hooks (core.hooksPath=.githooks, this repo only)
npm run build
cp config.example.json config.local.json
```

If the hooks did not install, see [Development](../README.md#development).

## 2. Fill in `config.local.json`

Replace every `<placeholder>` in these keys with a real value:

- `owner`
- `workItems`
- `codeHost.repo`
- `codeHost.clone.url`
- `codeHost.git.remote`
- `codeHost.git.protectedRemotes`
- `timezone`
- `forbiddenTerms`

Then:

- `codeHost.clone.reference` is optional: set it to an existing clone or delete the key, since a value left as a placeholder is refused.
- Set `workItems.auth.expiresAt` to the PAT expiry date shown when you created it.
- If a work item type has its own workflow, map its states: see [Work item types and state roles](configuration.md#work-item-types-and-state-roles).

## 3. Store the Azure DevOps PAT

- **Windows (runner):** keep `"secretRef": "dpapi:azdo"` and store it from PowerShell (see [Store a secret on Windows](operations.md#store-a-secret-on-windows)). The value is encrypted with DPAPI for your Windows user under `data/<owner-hash>/secrets/`.
- **macOS (development):** set `"secretRef": "env:AZDO_PAT"` and `export AZDO_PAT=...`.

## 4. Optional: set up the heartbeat

The heartbeat lets you check from another machine that the runner is alive. Set `heartbeat.enabled` to `true`, `heartbeat.repo` to the private status repo and `heartbeat.auth.expiresAt` to the token's expiry date, then store the token:

- **Windows (runner):** keep `"secretRef": "dpapi:heartbeat"` and store it the same way, with `secret set heartbeat`.
- **macOS (development):** set `"secretRef": "env:HEARTBEAT_TOKEN"` and `export HEARTBEAT_TOKEN=...`.

`check` then confirms the token can read the repo and that the repo is private, without writing anything. The running orchestrator checks privacy again before its first publish and never writes to a public repo.

To read it, see [Check the heartbeat from another machine](operations.md#check-the-heartbeat-from-another-machine).

## 5. Point `agent.command` at `claude.exe` (runner)

On the runner, set `agent.command` to the full path of `claude.exe` (find it with `where.exe claude`). The scheduled task's PATH can differ from your shell's, so on Windows a bare name or a `.cmd` shim is refused at startup.

- `check` reports the Claude login (`claude auth status`): an expiring login is a warning, a missing or expired one a failure.
- `start` fails if `auth status` cannot run at all.
- `start` and `check` refuse to run while `ANTHROPIC_API_KEY` is set.

## 6. Run the startup checks

```sh
node dist/main.js check    # startup checks + list current new assignments; writes nothing
```

What startup refuses, and where logs and state live: [Start and stop the agent](operations.md#start-and-stop-the-agent).

### `check` fails with `SELF_SIGNED_CERT_IN_CHAIN`

Make Node use the Windows certificate store for your user, then open a new PowerShell window:

```powershell
setx NODE_USE_SYSTEM_CA 1
```

- **Cause:** `check` fails with `fetch failed` and the cause is `SELF_SIGNED_CERT_IN_CHAIN`. An endpoint protection product is re-signing HTTPS traffic with its own root certificate. Windows trusts that root, Node's bundled list does not.
- **Node version:** it needs Node 22.15 or later (older versions ignore it).
- **No exception added:** Node trusts exactly what Windows already trusts.
- **Scheduled task:** `setx` only reaches processes started later. Sign out and back in (or reboot) before registering or starting the scheduled task, so the task gets it too.
- **Caveat:** such a product also sees every request in clear, tokens included, the same as it does for the browser.

## 7. Start at logon (Windows)

From a normal (non-elevated) PowerShell, after `npm run build`:

```powershell
powershell -ExecutionPolicy Bypass -File scripts\register-task.ps1      # optional: -ConfigPath <path> -TaskName <name>
Start-ScheduledTask -TaskName TicketAgent                               # start now instead of at next logon
powershell -ExecutionPolicy Bypass -File scripts\unregister-task.ps1    # remove it
```

- The task runs `node dist\main.js start` as your own user, never elevated.
- The orchestrator enforces `schedule.runWindow` itself.
- If it stops by itself (the PAT expired while running) it exits with code 2, so Task Scheduler's restart-on-failure applies. A restart with the expired PAT fails the startup check at once, and the task's bounded restart count ends the retries.

Disable sleep and hibernation on the runner while the run window is active: a sleeping host stops polling and kills runs.

## Next

- Try the workflow without touching the board: [Run in sandbox with the local mailbox](operations.md#run-in-sandbox-with-the-local-mailbox).
- Before the first acceptance test: [Prepare the acceptance test](operations.md#prepare-the-acceptance-test).

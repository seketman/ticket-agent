# Ticket Agent

An always-on agent built on Claude Code that works the tickets assigned to one developer: it analyzes, estimates, implements, reviews, acceptance tests in a browser, opens the PR, merges, resolves the ticket and logs the hours. The developer approves at two gates by email.

**Status:** milestone M4 runs live on the runner (`"sandbox": false`, under the time-boxed exception to design open item 28); gate emails still use the local mailbox while the Graph adapter waits on admin consent. What it does with a ticket, step by step: [operations.md](docs/operations.md#what-the-agent-does-with-a-ticket).

- Tools: Azure DevOps, GitHub, Microsoft 365 (Graph), Figma, Chrome, Claude Code. Each one sits behind an adapter, chosen by config.
- Client-specific values live only in a git-ignored `config.local.json`.

## Requirements

- Node.js 22.13 or later (uses the built-in `node:sqlite`)
- `gh` CLI, logged in as the owner (`gh auth login`)
- An Azure DevOps PAT with **Work Items: Read**, enough in sandbox mode; live mode (`"sandbox": false`) needs **Work Items: Read & write** (see [DevOps authentication](docs/design.md#devops-authentication))
- Claude Code logged in with a claude.ai account on the machine that runs the agent (`claude` then `/login`)
- `git`, with access to the code-host repo through the system credential manager
- Optional, for the [heartbeat](docs/design.md#heartbeat): a private GitHub repo for status files and a fine-grained GitHub PAT limited to it (**Contents: Read and write**, **Metadata: Read**)

## Quick start

1. Install, build and copy the example config ([setup step 1](docs/setup.md#1-install-and-build)):
   ```sh
   npm install && npm run build && cp config.example.json config.local.json
   ```
2. Replace every `<placeholder>` in `config.local.json` ([setup step 2](docs/setup.md#2-fill-in-configlocaljson), [configuration reference](docs/configuration.md)).
3. Store the Azure DevOps PAT ([setup step 3](docs/setup.md#3-store-the-azure-devops-pat)).
4. Check, then start in sandbox mode ([Run in sandbox](docs/operations.md#run-in-sandbox-with-the-local-mailbox)):
   ```sh
   node dist/main.js check    # startup checks + list current new assignments; writes nothing
   node dist/main.js start    # run the orchestrator until Ctrl+C
   ```
5. Answer the gates ([Answer a gate](docs/operations.md#answer-a-gate)):
   ```sh
   node dist/main.js reply 123 APPROVE
   ```

## Documentation

| Doc | Read it when |
|---|---|
| [docs/setup.md](docs/setup.md) | You set up a runner for the first time: install, config, secrets, certificates, start at logon. |
| [docs/operations.md](docs/operations.md) | You run the agent day to day: sandbox runs, gates, resets, blocked tickets, acceptance tests, Gate 2, heartbeat. |
| [docs/configuration.md](docs/configuration.md) | You need a `config.local.json` key: type, default and meaning. |
| [docs/design.md](docs/design.md) | You need the why: architecture, state machine, security model, open items. |
| [CHANGELOG.md](CHANGELOG.md) | You want what changed in each design version. |

## Development

```sh
npm run typecheck
npm test
```

The pre-commit, commit-msg and pre-push hooks reject any term from `forbiddenTerms` in `config.local.json`. They check staged content and paths, commit messages (`#` lines included), pushed commits and branch names. Without a real `config.local.json` the hooks reject everything.

- **Matching** ignores case and separators, so `acme-secret` also catches `Acme Secret`, `acme_secret` and `AcmeSecret`. It is substring matching, so prefer distinctive terms of 4+ characters.
- **Binaries:** UTF-16 files are decoded and scanned; other binaries are rejected unless a glob in `forbiddenTermsBinaryAllow` covers them (their paths are still checked).
- **Identities:** commit and push identities (author and committer name and email) are checked too.

The hooks only run once installed: `npm install` installs them through the `prepare` script, which sets `core.hooksPath=.githooks` in this repository's local git config. They are **not** active when:

- `npm install --ignore-scripts` was used (or `ignore-scripts=true` is set in an npm config): `prepare` never runs.
- `core.hooksPath` was already set to something else (another hook manager): `prepare` leaves it alone and says so.

In either case run `npm run hooks:install`, which replaces any existing `core.hooksPath` and prints the value it replaced. `check` and `start` log a `hooks.not-installed` warning while the hooks are inactive in a git checkout of this package; they never fail because of it.

## License

[MIT](LICENSE)

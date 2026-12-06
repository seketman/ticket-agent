# Ticket Agent

An always-on agent built on Claude Code that works the tickets assigned to one developer: it analyzes, estimates, implements, reviews, smoke tests, opens the PR, merges, resolves the ticket and logs the hours. The developer approves at two gates by email.

**Status:** design phase. No code yet.

- Design: [docs/design.md](docs/design.md)
- Tools: Azure DevOps, GitHub, Microsoft 365 (Graph), Figma, Chrome, Claude Code. Each one sits behind an adapter, chosen by config.
- Client-specific values live only in a git-ignored `config.local.json`.

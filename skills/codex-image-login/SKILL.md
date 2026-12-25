---
name: codex-image-login
description: >-
  Sign in a new or existing ChatGPT Codex account into an isolated codex-image profile for
  multi-account image generation and automatic quota failover. Use when the user runs
  /codex-image-login, /login for codex-image, or asks to add or re-authenticate a Codex account;
  do not use for generating images or managing non-Codex credentials.
---

# codex-image-login

Add or re-authenticate a ChatGPT Codex account for `codex-image-mcp` failover.

## Workflow

1. Parse optional inputs: lowercase account `name` (omit to auto-assign `account-2`, `account-3`, ...), `--use` (`activate: true`), and `--device-auth`.
2. **Interactive device auth:** Browser OAuth cannot show a device code inside MCP; for `--device-auth` or headless SSH, instruct the user to run `codex-image login <name> --device-auth` in an interactive terminal.
3. **MCP-first, CLI fallback:** Call `codex_image_login({ name?, activate? })` when mounted (180s OAuth timeout); otherwise run `codex-image login [name] [--use] --text`.
4. Report signed-in account name, email, plan, active account, and `ready_count/total_count`. Never print tokens or `auth.json`.

## Exit Codes

- `0`: Login succeeded (`{ok: true, account, active, ready_count, total_count}`).
- `1`: Missing `codex` CLI, invalid name, timeout, or auth error (`{ok: false, errors: [{msg, fix}]}`); surface `fix`.

Read [references/accounts-and-login.md](references/accounts-and-login.md) for isolated `CODEX_HOME` paths, naming rules, and failover behavior.

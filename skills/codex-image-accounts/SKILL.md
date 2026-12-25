---
name: codex-image-accounts
description: >-
  List, switch active, clear cooldown, or remove ChatGPT Codex accounts configured for
  codex-image multi-account failover. Use when the user runs /codex-image-accounts or asks to
  inspect, switch, clear cooldown, or remove codex-image accounts; do not use for OAuth login
  or image generation.
---

# codex-image-accounts

Inspect and manage the multi-account Codex pool used by `codex-image-mcp`.

## Workflow

1. Map the request to MCP tool `codex_image_accounts`:
   - List (default): `{ action: "list" }`
   - Switch active: `{ action: "use", name: "<name>" }`
   - Clear cooldown: `{ action: "clear_cooldown", name? }`
   - Remove saved profile: `{ action: "remove", name: "<name>" }` (built-in `default` cannot be removed)
2. **CLI fallback:** When MCP is disabled or unavailable, run `codex-image accounts [list | use <name> | clear-cooldown [name] | remove <name>] --text`.
3. Display the pool cleanly (active `*`, `ready` / `cooldown until ...` / `not logged in`, email, plan). Never print tokens or `auth.json`.

## Exit Codes

- `0`: Action succeeded (`{ok: true, active, ready_count, total_count, accounts[]}`).
- `1`: Unknown/invalid account, not logged in, or attempting to remove `default` (`{ok: false, errors: [{msg, fix}]}`).

Read [references/accounts-and-login.md](references/accounts-and-login.md) for cooldown mechanics, storage layout, and failover rules.

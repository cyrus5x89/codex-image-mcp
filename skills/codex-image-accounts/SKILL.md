---
name: codex-image-accounts
description: >-
  List, switch active, clear cooldown, or remove ChatGPT Codex accounts configured for codex-image multi-account image generation failover. Use when the user runs /codex-image-accounts or asks to check/switch/manage codex-image accounts.
---

# /codex-image-accounts

Inspect and manage the multi-account Codex pool used by `codex-image-mcp`.

## Procedure

1. Map the user's request to `codex_image_accounts` (MCP server `codex-image`):
   - Default / list: `{ action: "list" }`
   - Switch active account (`use <name>`): `{ action: "use", name: "<name>" }`
   - Clear cooldown (`clear-cooldown [name]`): `{ action: "clear_cooldown", name? }`
   - Remove saved account (`remove <name>`): `{ action: "remove", name: "<name>" }` (cannot remove built-in `default`)
2. If `codex_image_accounts` is not mounted in the current session, run `codex-image accounts [list|use <name>|clear-cooldown [name]|remove <name>] --text`.
3. Display the account pool cleanly (active marker `*`, `ready` / `cooldown until ...` / `not logged in`, email & plan). Never print tokens or `auth.json` contents.

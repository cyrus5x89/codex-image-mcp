---
name: codex-image-login
description: >-
  Sign in a new or existing ChatGPT Codex account into an isolated codex-image profile for multi-account image generation and automatic quota failover. Use when the user runs /codex-image-login, /login for codex-image, or asks to add/login another ChatGPT Codex account.
---

# /codex-image-login

Add or re-authenticate a ChatGPT Codex account for `codex-image-mcp` multi-account failover.

## Procedure

1. Parse optional arguments from the user message:
   - Account name (lowercase, e.g. `acc2`, `work`, `default`). If omitted, omit `name` so `codex-image` auto-assigns the next free slot (`account-2`, `account-3`, …).
   - `--use` / "set active": pass `activate: true`.
   - `--device-auth` / headless SSH: browser OAuth cannot display a device code inside MCP; instruct the user to run `codex-image login <name> --device-auth` directly in their interactive terminal (or run it via interactive shell if appropriate).
2. Call MCP tool `codex_image_login` (from server `codex-image`) with `{ name?, activate? }`:
   - If the user's browser opens for ChatGPT OAuth, wait for completion (default timeout 180s).
   - If `codex_image_login` is unavailable in the current session, run `codex-image login [name] [--use] --text` via terminal.
3. Report the result concisely:
   - Signed-in account name, email, ChatGPT plan, active account, and `ready_count/total_count`.
   - If the login failed or timed out, print the `fix` hint (e.g. `codex-image login <name> --device-auth`).

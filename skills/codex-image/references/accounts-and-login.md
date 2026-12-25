# Multi-Account Login, Failover & Config Reference

## 1. Account Isolation & Storage Layout

- **Built-in `default` account:** Uses `$CODEX_HOME` (defaults to `~/.codex`). Cannot be removed by `codex-image accounts remove` (use `codex logout` instead).
- **Named accounts:** Each named account gets an isolated `CODEX_HOME` directory at `~/.config/codex-image-mcp/accounts/<name>/` (override root with `CODEX_IMAGE_ACCOUNTS_DIR`) using `-c cli_auth_credentials_store=file` so accounts never overwrite OS keychain entries or each other.
- **State file:** `~/.config/codex-image-mcp/accounts.json` tracks `active`, `added_at`, `cooldown_until`, `last_used_at`, and `last_error`.
- **Naming rules:** Lowercase `^[a-z0-9][a-z0-9._-]{0,63}$` (no leading/trailing whitespace, no trailing `.`, no `..`, no Windows reserved names). Omitting `name` auto-assigns `default` if `~/.codex` is not logged in and no named accounts exist, otherwise `account-2`, `account-3`, ...

## 2. Login Flows

- **MCP (`codex_image_login`):** Accepts `{ name?, activate?, timeout_sec? }` (default timeout `180`, clamped `5..600`). Runs browser OAuth via `codex login -c cli_auth_credentials_store=file`.
- **CLI (`codex-image login`):** `codex-image login [name] [--use] [--device-auth] [--text]`.
- **Headless / SSH (`--device-auth`):** Requires an interactive TTY so the user can see the login URL and one-time code. MCP and non-TTY callers fail fast with an actionable `fix` hint to run `codex-image login <name> --device-auth` in an interactive terminal.
- **Ghost cleanup:** If `codex login` exits `0` or fails without saving `auth.json`, newly created named account directories are removed automatically.

## 3. Account Management

| Action | MCP `codex_image_accounts` | CLI `codex-image accounts` |
| :--- | :--- | :--- |
| List pool | `{ action: "list" }` | `codex-image accounts [list] [--text]` |
| Switch active | `{ action: "use", name: "<name>" }` | `codex-image accounts use <name> [--text]` |
| Clear cooldown | `{ action: "clear_cooldown", name? }` | `codex-image accounts clear-cooldown [name] [--text]` |
| Remove profile | `{ action: "remove", name: "<name>" }` | `codex-image accounts remove <name> [--text]` |

Aliases accepted by CLI: `rm` and `logout` for `remove`; `clear_cooldown` for `clear-cooldown`.

## 4. Automatic Quota & Auth Failover

- **Selection order:** Starts with `active`, then rotates through remaining logged-in ready accounts.
- **Quota hit (`429` / `usage_limit_reached` / `rate_limit_exceeded`):** Records `cooldown_until` from `resets_at` (or `now + 3600s` fallback), rotates `active` to the next ready account, and retries the image on the next account in the same call with a warning (`auto-switched Codex account ...`).
- **Auth failure (`401` / expired token):** Falls through to the next ready account with a warning instructing re-login (`codex-image login <name>`).
- **All accounts exhausted:** Returns `{ ok: false, quota: true, exit: 5, errors: [{ msg, fix, quota: true, resets_at }] }`. Future calls fail fast before spawning `codex` or claiming output files until cooldown expires or is cleared.
- **Pinned account (`account` / `--account`):** Runs only that single account; never flips `active` and never fails over to other accounts.

## 5. Non-Secret Security Policy

- `readAuthMeta` decodes only display claims (`email` and `chatgpt_plan_type`) from the JWT payload in `auth.json`.
- Never log, echo, or commit `auth.json`, `access_token`, `refresh_token`, `id_token`, or `OPENAI_API_KEY`.
- `codex_image_doctor` reports only a boolean `openai_api_opt_in.configured` flag.

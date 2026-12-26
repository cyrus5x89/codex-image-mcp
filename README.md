<p align="center">
  <img src="assets/logo.svg" width="80" height="80" alt="Codex Image MCP Logo">
</p>

<h1 align="center">codex-image-mcp</h1>

<p align="center">
  <strong>Zero-Dependency MCP Server, CLI &amp; Skill for OpenAI Codex Built-in <code>image_gen</code></strong><br>
  <em>ChatGPT Subscription First ($0 API Key) · Optional Opt-in <code>OPENAI_API_KEY</code> · 20 Presets · 4 Look Groups</em>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/Antigravity-agy%20plugin-18181B?style=flat-square" alt="Antigravity Plugin">
  <img src="https://img.shields.io/badge/OpenCode-MCP%20%2B%20Skill-18181B?style=flat-square" alt="OpenCode MCP">
  <img src="https://img.shields.io/badge/Codex-plugin-18181B?style=flat-square" alt="Codex Plugin">
  <img src="https://img.shields.io/badge/Node.js-22%2B%20zero--deps-27272A?style=flat-square" alt="Node 22+">
  <img src="https://img.shields.io/badge/license-MIT%20%2B%20No%20Claude-111111?style=flat-square" alt="MIT + No Claude">
</p>

Standalone, zero-dependency **MCP server** (stdio JSON-RPC 2.0), **CLI**, and **Agent Skill** for generating and editing raster images via the official **OpenAI Codex CLI** built-in `image_gen` tool using your **ChatGPT subscription** (`codex login`, no API key required), with an optional explicit opt-in **`OPENAI_API_KEY`** fallback (`gpt-image-2`, `gpt-image-1.5`, etc.).

- **Zero npm dependencies**: runs directly on **Node.js 22+** built-ins (`fetch`, `FormData`, `node:fs`, `node:child_process`, `node:test`).
- **ChatGPT plan first + multi-account auto-failover**: defaults to `codex exec` + built-in `image_gen` (`$0` API billing). Sign in multiple ChatGPT accounts (`codex-image login acc2`) and automatically switch to the next available account when one hits `429` / `usage_limit_reached`. Never silently falls back to paid API calls.
- **20 structured presets + 4 orthogonal look groups**: compiles lean requests into a canonical 14-field prompt spec without contradictory modifiers.
- **Hardened for agent loops**: atomic output reservation (`O_CREAT | O_EXCL`), 0-byte/stub PNG guard (`>= 10 KB` + header check), `429` / `resets_at` quota exit (`5`), session-scoped recovery from `~/.codex/generated_images/<session_id>/`, and aspect-ratio drift QA (`> 8%`).

---

## Architecture & Pipeline

```mermaid
flowchart TD
    subgraph CLIENT["MCP Clients (Antigravity / Codex / OpenCode) & CLI"]
        CALL["MCP Tool or CLI Call\ncodex_image_generate | codex_image_edit\ncodex_image_list | codex_image_config | codex_image_doctor"]
    end

    subgraph COMPILE["1. Validate & Compile Prompt Spec"]
        V1["Validate preset (20 use cases)\n+ looks (max 1 per group: lens / format / light / finish)\n+ edit min_refs & ref file existence\n+ safe filename stem (no path traversal)"]
        V2["Merge into canonical 14-field spec\nPreset defaults -> Look modifiers -> set overrides\nAuto 'no text in the image' if words omitted (generate)\nLabel Input images (Image 1: edit target / reference)"]
        DRY{"dry_run = true?"}
    end

    subgraph CLAIM["2. Preflight & Atomic Path Claim"]
        LOCK["Preflight codex bin or OPENAI_API_KEY\nCreate stem.prompt.txt with O_CREAT | O_EXCL\nAuto-version (-2, -3) and variants (-v1, -v2)"]
    end

    subgraph EXEC["3. Execution Pool (max 3 workers)"]
        ROUTE{"Backend?\n(default: codex)"}
        subgraph CODEX["Default: ChatGPT Subscription (codex exec)"]
            SPEC["Write temp .codex-image-stem.spec.txt\n(avoids inline multi-line truncation)"]
            REFS["Prepend view_image instructions for each ref\n(loads local images into Codex EDIT flow context)"]
            SPAWN["Spawn: codex exec --ignore-user-config -m gpt-6.2-sol\n-c model_reasoning_effort=low -c model_provider=openai\n-c approval_policy=never -s workspace-write\n--skip-git-repo-check - (cwd + stdin prompt)\nBuilt-in image_gen via ChatGPT login (900s timeout)"]
        end
        subgraph OPENAI["Opt-in: Paid OpenAI Images API (api='openai')"]
            API["POST /v1/images/generations (JSON)\nor /v1/images/edits (multipart FormData with refs)\nAuth via OPENAI_API_KEY (strips key on cross-host redirect)"]
        end
    end

    subgraph GUARD["4. Verify, Quota Guard & Session Recovery"]
        CHK1{"Codex output valid?\nmtime >= t0 - 1s\nsize >= 10 KB\nvalid PNG / JPEG / WebP"}
        CHK_OAI{"OpenAI output valid?\nHTTP 200 + >= 10 KB\nvalid PNG / JPEG / WebP"}
        Q429{"429 or\nusage_limit_reached?"}
        QERR["Return structured quota error (exit 5)\nwith local resets_at time (stop retry loops)"]
        REC["Session-Scoped Recovery (Codex path)\nParse UUID session IDs from this call's log only\nScan ~/.codex/generated_images/session_id/\nCopy newest valid fresh image to target"]
        CHK2{"Recovered &\nvalid >= 10 KB?"}
        CLEAN["Delete unrecoverable 0-byte stub\nReturn actionable error + log tail"]
    end

    subgraph QA["5. Aspect QA & Response"]
        ASP["Compare actual WxH vs requested aspect\nFlag aspect_off: true if drift > 8%"]
        OUT["Return structured JSON\n{ ok, api, images[], prompt_file, warnings[], errors[] }"]
    end

    CALL --> V1 --> V2 --> DRY
    DRY -- "Yes (0 model calls)" --> OUT
    DRY -- "No" --> LOCK --> ROUTE
    ROUTE -- "codex (default)" --> SPEC --> REFS --> SPAWN --> CHK1
    ROUTE -- "openai (opt-in)" --> API --> CHK_OAI
    CHK1 -- "Pass" --> ASP
    CHK1 -- "Missing / 0-byte" --> Q429
    CHK_OAI -- "Pass" --> ASP
    CHK_OAI -- "Error / 429 / corrupt" --> CLEAN
    Q429 -- "Yes" --> QERR --> OUT
    Q429 -- "No" --> REC --> CHK2
    CHK2 -- "Yes" --> ASP
    CHK2 -- "No" --> CLEAN --> OUT
    ASP --> OUT
```

### Pipeline Stages Explained

1. **Preset + Look Compiler (`src/prompt.mjs`)**
   - **20 built-in presets** (12 `generate`, 8 `edit`) based on Codex's Apache-2.0 `imagegen` taxonomy.
   - **4 orthogonal look groups** (`lens`, `format`, `light`, `finish`) with **max 1 look per group** so conflicting shortcuts fail fast before invoking any model.
   - Outputs a deterministic **14-field labeled spec** (`Use case` through `Avoid`). Automatically adds `"no text in the image"` when `words` is omitted on generate presets (except text-first presets like `ui-mockup`, `infographic-diagram`, `productivity-visual`, `storyboard`, `scientific-educational`).
2. **Preflight & Atomic Output Claim (`src/run.mjs`, `src/image.mjs`)**
   - Verifies the `codex` binary (or `OPENAI_API_KEY` for `api: "openai"`) before creating directories or files, and rejects unsafe stems (`/`, `\`, `..`, reserved device names).
   - Atomically claims `<stem>.prompt.txt` with `O_CREAT | O_EXCL`, increments suffixes (`-2`, `-3`, …), and labels multi-variant outputs `-v1.png`, `-v2.png` so concurrent agent runs never collide.
3. **Default ChatGPT Path (`src/codex.mjs`)**
   - Invokes `codex exec --ignore-user-config -m gpt-6.2-sol -c model_reasoning_effort=low -c model_provider=openai -c approval_policy=never -s workspace-write --skip-git-repo-check -` with `cwd` and pipes instructions over stdin (zero user text in argv, safe on Windows `.cmd` and Unix shells) using your signed-in ChatGPT subscription (`codex login`). Locking `-m gpt-6.2-sol` (override via `CODEX_IMAGE_CODEX_MODEL`), `model_reasoning_effort=low`, `model_provider=openai`, `approval_policy=never`, and `--ignore-user-config` (automatically retrying without `--ignore-user-config` on older Codex CLI builds) keeps image runs fast and prevents user `config.toml` defaults (e.g. `gpt-6.3-astra`, `xhigh` reasoning, MCP servers, or proxy providers) from interfering with built-in `image_gen`.
   - Passes the compiled spec via a temporary `.codex-image-<stem>-<id>.spec.txt` file (deleted automatically on exit) and instructs Codex to preload local references with `view_image` so built-in `image_gen` runs in true **EDIT flow**.
4. **Optional Opt-in OpenAI API Path (`src/openai.mjs`)**
   - Used **only** when explicitly requested via `api: "openai"` (MCP) or `--api openai` (CLI).
   - Sends `POST /v1/images/generations` (no refs) or multipart `POST /v1/images/edits` (with refs, defaulting to `size: "auto"` when no aspect is set) using `OPENAI_API_KEY`. Defaults to `gpt-image-2` — pass `model: "gpt-image-1.5"` explicitly when requesting native `background: "transparent"`.
   - Uses manual redirect handling that strips `Authorization` if a redirect crosses origins.
5. **Hardening, Recovery & Aspect QA (`src/codex.mjs`, `src/image.mjs`, `src/run.mjs`)**
   - **Stub guard**: pure-JS PNG / JPEG / WebP header reader + `>= 10 KB` minimum size check (zero external binaries needed on macOS, Windows, or Linux).
   - **Quota guard**: detects `429 Too Many Requests` / `usage_limit_reached`, converts `resets_at` to local time, and exits with code `5` (`quota: true`) so agents stop retrying.
   - **Session-scoped recovery**: if Codex generates an image inside `~/.codex/generated_images/<session_id>/` but fails to copy it to the target path, recovers **only** from session UUIDs printed by *that* invocation (preventing parallel-job cross-contamination).
   - **Aspect QA**: warns with `aspect_off: true` whenever actual `W × H` drifts `> 8%` from the requested aspect ratio.

---

## Prerequisites

- **Node.js 22+**
- **OpenAI Codex CLI** (for the default ChatGPT subscription path):
  ```bash
  npm install -g @openai/codex
  codex login
  ```
- *(Optional)* `OPENAI_API_KEY` in your environment or `~/.env` — only needed if you explicitly opt in to `--api openai` / `api: "openai"`.

---

## Install (Marketplace Standard)

### Antigravity (`agy`)
Installs both the `codex-image` MCP server (`mcp_config.json`) and the `codex-image` skill in one command:
```bash
agy plugin install https://github.com/cyrus5x89/codex-image-mcp
```

### OpenCode
Register the MCP server globally without cloning (uses `package.json` `bin` via `npx`) and optionally install the skill:
```bash
opencode mcp add --global codex-image -- npx -y github:cyrus5x89/codex-image-mcp
npx skills add cyrus5x89/codex-image-mcp -g
```
Or add directly to `~/.config/opencode/opencode.json`:
```json
{
  "mcp": {
    "servers": {
      "codex-image": {
        "type": "local",
        "command": ["npx", "-y", "github:cyrus5x89/codex-image-mcp"]
      }
    }
  }
}
```

### OpenAI Codex (Skill)
```bash
codex plugin marketplace add cyrus5x89/codex-image-mcp
codex plugin add codex-image-mcp@codex-image-mcp
```

### Local Clone & All-in-One Setup Script

```bash
git clone https://github.com/cyrus5x89/codex-image-mcp.git
cd codex-image-mcp

# Verify prerequisites
bun scripts/cli.mjs doctor --text

# Preview which client configs, bin, and skills will be updated (writes nothing)
bun setup.mjs --dry-run

# Register `codex-image` MCP server, CLI symlink (~/.local/bin/codex-image), and 3 skills
bun setup.mjs --out ~/Pictures/codex-image
# Use --all to configure all 3 clients, --check to verify read-only, or --home <dir> for isolated installs
```

### Configure Default Output Folder (Save Anywhere)

By default, images are saved to `<cwd>/images`. You can configure any easy-to-find folder once (e.g. `~/Pictures/codex-image` or `~/Desktop/AI-Images`) — saved in `~/.config/codex-image-mcp/config.json`:

- **Inside Antigravity / OpenCode / Codex chat** (via MCP tool `codex_image_config`):
  Ask your agent: *"Set codex-image output folder to `~/Pictures/codex-image`"* (or `reset: true` to revert).
- **Via CLI** (works with local clone or `npx`):
  ```bash
  node scripts/cli.mjs config --out ~/Pictures/codex-image --text
  # View current folder
  node scripts/cli.mjs config --text
  # Reset back to <cwd>/images
  node scripts/cli.mjs config --reset --text
  ```
- **During setup**: `node setup.mjs --out ~/Pictures/codex-image`
- **Via environment variable**: `CODEX_IMAGE_OUT_DIR=~/Pictures/codex-image`

**Output folder precedence**: explicit per-call `out` / `--out` → `CODEX_IMAGE_OUT_DIR` → saved `config.json` `out_dir` → `<cwd>/images`.

Registered client config paths:

| Client | Config Path (Mac / Linux / Windows home-relative) | Server Key |
|---|---|---|
| Antigravity | `~/.gemini/config/mcp_config.json` | `mcpServers["codex-image"]` |
| OpenCode | `~/.config/opencode/opencode.json` | `mcp.servers["codex-image"]` |
| Codex | `~/.codex/config.toml` | `[mcp_servers.codex-image]` |

---

## MCP Tools & Resource

| Tool / Resource | Description |
|---|---|
| `codex_image_list` | List all 20 presets, 4 look groups (19 looks), and 14 overridable schema fields. |
| `codex_image_generate` | Generate 1–6 images from any `generate` preset + `looks` + optional `words`, `set`, `refs`, `dry_run`, or opt-in `api: "openai"`. |
| `codex_image_edit` | Edit or composite local images (`refs` required; `Image 1` = edit target preloaded via `view_image`). |
| `codex_image_config` | View, set, or reset the persistent default output folder (`~/.config/codex-image-mcp/config.json`, supports `~`). |
| `codex_image_login` | Sign in an additional ChatGPT Codex account into an isolated profile (`~/.config/codex-image-mcp/accounts/<name>/`) for automatic quota failover. |
| `codex_image_accounts` | List all configured Codex accounts (ready / cooldown / email / plan), switch active account, remove a saved account, or clear cooldown. |
| `codex_image_doctor` | Verify `codex` CLI binary, version, multi-account pool status, effective output folder, and whether opt-in `OPENAI_API_KEY` is configured (boolean only). |
| `codex-image://guide` | MCP markdown resource (`skills/codex-image/references/guide.md`) covering Look Bible rules, ingredient-first realism, and visual QA. |

---

## Presets & Look Groups

### 20 Built-in Presets (`presets/image_presets.json`)

- **Generate (12)**: `photorealistic-natural` (3:2), `product-mockup` (1:1), `ads-marketing` (4:5), `ui-mockup` (16:9), `infographic-diagram` (4:5), `scientific-educational` (16:9), `productivity-visual` (16:9), `logo-brand` (1:1), `illustration-story` (3:2), `stylized-concept` (16:9), `historical-scene` (16:9), `storyboard` (16:9).
- **Edit (8, require `refs`)**: `text-localization`, `identity-preserve`, `precise-object-edit`, `lighting-weather`, `background-extraction`, `style-transfer`, `compositing` (`min_refs: 2`), `sketch-to-render`.

### 4 Orthogonal Look Groups (max 1 per group)

| Group | Looks |
|---|---|
| `lens` | `24mm`, `35mm`, `50mm`, `85mm`, `macro` |
| `format` | `ads` (4:5), `story` (9:16), `thumb` (16:9), `square` (1:1), `hero` (16:9) |
| `light` | `studio`, `golden`, `window`, `flash`, `night` |
| `finish` | `film` (Portra 400), `clean`, `phone` (UGC), `clay` (3D matte) |

---

## Multi-Account Login & Auto-Switch

Keep multiple ChatGPT accounts signed in — each named account lives in its own isolated `CODEX_HOME` folder (`~/.config/codex-image-mcp/accounts/<name>/`, using `cli_auth_credentials_store=file`) alongside your built-in `default` (`~/.codex`) login.

When generating or editing images, if the active account hits `429` / `usage_limit_reached` (or an expired-token auth error), `codex-image-mcp` automatically records its `resets_at` cooldown in `~/.config/codex-image-mcp/accounts.json` and switches to the next ready account in the same call.

**Slash commands (Antigravity `agy` / OpenCode / Codex):**
- `/codex-image-login [name]` — sign in a new or existing ChatGPT Codex account into an isolated profile.
- `/codex-image-accounts [list|use <name>|remove <name>|clear-cooldown]` — inspect or manage saved accounts.

Run `node setup.mjs` to register both the MCP server and the bundled slash-command skills (`codex-image`, `codex-image-login`, `codex-image-accounts`).

```bash
# Add a second ChatGPT account (opens browser OAuth; omit name to auto-assign account-2, account-3...)
codex-image login acc2 --text

# Headless / SSH login via device code
codex-image login acc3 --device-auth --text

# Check account pool status (ready vs cooldown)
codex-image accounts --text

# Manually switch active account, clear cooldown, or remove a saved account
codex-image accounts use acc2 --text
codex-image accounts clear-cooldown acc2 --text
codex-image accounts remove acc3 --text

# Pin a specific account for one run
codex-image product-mockup "minimal ceramic mug" --account acc2 --text
```

---

## CLI Examples

```bash
# List presets and looks
node scripts/cli.mjs --list --text

# Dry-run: inspect compiled 14-field spec (0 model calls)
node scripts/cli.mjs product-mockup "matte black pour-over kettle on oak counter" \
  --look 50mm,ads,window,clean --dry --text

# Generate via ChatGPT subscription (default Codex CLI path)
node scripts/cli.mjs photorealistic-natural "barista pouring latte art in morning window light" \
  --look 35mm,hero,window,film --name barista-hero --out ./images

# Edit an existing image (Image 1 = edit target, loaded via view_image)
node scripts/cli.mjs lighting-weather "shift scene to warm golden hour sunlight" \
  --ref ./images/barista-hero.png --look golden --name barista-golden

# Explicit opt-in to paid OpenAI Images API (requires OPENAI_API_KEY)
node scripts/cli.mjs product-mockup "minimal ceramic mug on warm travertine stone" \
  --look 50mm,square,studio,clean --api openai --model gpt-image-2 --quality high
```

---

## Environment Variables

| Variable | Purpose |
|---|---|
| `CODEX_IMAGE_OUT_DIR` | Override default output folder (higher priority than `config.json`, lower than per-call `out` / `--out`). |
| `CODEX_IMAGE_CONFIG_PATH` | Override config file path (default `~/.config/codex-image-mcp/config.json`). |
| `CODEX_IMAGE_ACCOUNTS_DIR` | Override isolated multi-account `CODEX_HOME` root (default `~/.config/codex-image-mcp/accounts`). |
| `CODEX_HOME` | Override Codex home directory (default `~/.codex`, used for session recovery in `generated_images/`). |
| `CODEX_IMAGE_CODEX_BIN` | Override path to `codex` executable. |
| `CODEX_IMAGE_CODEX_MODEL` | Override locked Codex agent model for built-in `image_gen` (default `gpt-6.2-sol`; rejects OpenAI Images API slugs like `gpt-image-*`, `chatgpt-image-*`, `dall-e-*`). |
| `CODEX_IMAGE_CODEX_TIMEOUT` | Shorter Codex timeout override in seconds (`1..899`, default `900`). |
| `CODEX_IMAGE_MAX_WORKERS` | Cap variant concurrency (`1..3`, default `3`). |
| `OPENAI_API_KEY` | Optional API key used **only** when explicitly opting in via `--api openai` / `api: "openai"`. |
| `CODEX_IMAGE_OPENAI_MODEL` | Default model for opt-in OpenAI API calls (default `gpt-image-2`). |
| `CODEX_IMAGE_OPENAI_URL` | Loopback-only test override (`http://127.0.0.1:<port>` or `http://localhost:<port>`). |
| `CODEX_IMAGE_NODE_BIN` | Explicit Node executable path written by `setup.mjs`. |

---

## Testing

```bash
bun run check
# or
bun test test
```

## License

MIT License with No Anthropic / No Claude Exclusion (see [LICENSE](LICENSE)). Preset taxonomy aligned with OpenAI Codex's Apache-2.0 `imagegen` skill.

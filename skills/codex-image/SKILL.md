---
name: codex-image
description: >-
  Generate or edit raster images using codex-image-mcp (OpenAI Codex CLI built-in image_gen
  over your ChatGPT subscription, zero API key by default, with optional opt-in OPENAI_API_KEY).
  Provides 20 structured presets (12 generate, 8 edit), 4 orthogonal look groups (lens, format,
  light, finish), atomic output claiming, session-scoped recovery, and aspect QA.
  Use for photos, product shots, ads, UI mockups, storyboards, cutouts, relighting, or composites;
  do not use for vector SVG authoring, video rendering, or non-image tasks.
---

# codex-image

MCP-first raster image generator and editor. Call the `codex-image` MCP tools (`codex_image_list`, `codex_image_generate`, `codex_image_edit`, `codex_image_config`, `codex_image_doctor`, `codex_image_login`, `codex_image_accounts`) when mounted; fall back to the `codex-image` CLI (`~/.local/bin/codex-image` or `bun scripts/cli.mjs`) when MCP is disabled (e.g., OpenCode default) or unavailable.

## Workflow

1. **Default output folder (optional):** Call `codex_image_config({ out_dir: "<path>" })` (or `codex-image config --out <path>`) once to persist a default save folder.
2. **Select preset and looks:** Run `codex_image_list` (or `codex-image --list`) once to inspect the 20 presets (12 generate, 8 edit) and 4 orthogonal look groups (`lens`, `format`, `light`, `finish`; max 1 per group).
   - **Live-Action-Only Optics:** Never pass `lens` (`24mm`-`macro`), photo `finish` (`film`, `phone`), or camera specs (`mm`, `f/stop`, `5600K`, shutter, ISO, `eyes directly to lens`) on stylized 2D/3D presets (`stylized-concept`, `illustration-story`, `storyboard`, `logo-brand`, `scientific-educational`).
3. **Keep requests lean:** Describe only subject, action, concrete setting, and material cues not already locked by `preset`, `looks`, `words`, `refs`, or `set`.
4. **Dry-run complex specs:** Pass `dry_run: true` (`--dry`) to inspect the compiled 14-field spec with 0 model calls.
5. **Generate vs. Edit:**
   - New images (including ref-guided generation): `codex_image_generate` / `codex-image <preset> "<request>"`.
   - Local image edits: `codex_image_edit` with `refs` (`Image 1` = edit target preloaded via `view_image`; `compositing` requires >= 2 refs).
   - Default backend is `api: "codex"` (ChatGPT subscription with automatic multi-account failover). Pass `api: "openai"` (`--api openai`) only when the user explicitly opts in to paid `OPENAI_API_KEY` billing.
6. **Visual QA:** Inspect every saved image at 100% and thumbnail size; check `warnings[]` for `aspect_off: true` (>8% drift) or automatic account switches. Iterate one detail at a time via `set` or `codex_image_edit`.

## Exit Codes & JSON Contract

| Code | Meaning | JSON Shape |
| :--- | :--- | :--- |
| `0` | Success (or `--help` / `--list` / `--dry`) | `{ok: true, images[], prompt_file, warnings[], errors: []}` |
| `1` | Validation, auth, missing CLI/ref, or runtime error | `{ok: false, errors: [{msg, fix}]}` |
| `5` | Quota exhausted (`429` / all accounts in cooldown) | `{ok: false, quota: true, exit: 5, errors: [{msg, fix, resets_at}]}` |

On exit `5` (`quota: true`), stop retrying until `resets_at` or add another account with `codex-image login <name>`.

## References (Read Lazily)

- Read [references/guide.md](references/guide.md) (MCP resource `codex-image://guide`) when planning multi-image series (Look Bible), ingredient-first refs, or visual QA.
- Read [references/cli-and-presets.md](references/cli-and-presets.md) when you need the full preset/look catalog, 14 schema fields, CLI flags, or environment variables.
- Read [references/accounts-and-login.md](references/accounts-and-login.md) when troubleshooting multi-account login, failover, cooldowns, or output config precedence.

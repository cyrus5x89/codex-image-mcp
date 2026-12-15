---
name: codex-image
description: >-
  Generate or edit raster images using codex-image-mcp (OpenAI Codex CLI built-in image_gen
  over your ChatGPT subscription, zero API key by default, with optional opt-in OPENAI_API_KEY).
  Provides 20 structured presets (12 generate, 8 edit), 4 orthogonal look groups (lens, format,
  light, finish), atomic output claiming, session-scoped recovery, and aspect QA.
  Use when asked to generate or edit photos, product shots, ads, UI mockups, storyboards,
  cutouts, relighting, or composites.
---

# codex-image

Use the bundled `codex-image` MCP tools (`codex_image_list`, `codex_image_generate`, `codex_image_edit`, `codex_image_login`, `codex_image_accounts`, `codex_image_config`, `codex_image_doctor`) for raster image generation and editing. If MCP tools are not registered in the current client (e.g. skill-only Codex plugin install), invoke the equivalent CLI (`codex-image ...` or `node scripts/cli.mjs ...`).

## Workflow

1. **Optional default output folder**: if the user wants generated images saved to a specific easy-to-find folder (e.g. `~/Pictures/codex-image` or `~/Desktop/images`), call `codex_image_config({ out_dir: "<path>" })` once (persists in `~/.config/codex-image-mcp/config.json`).
2. **Discover presets & looks once**: call `codex_image_list` (20 presets: 12 generate, 8 edit; 4 look groups: `lens`, `format`, `light`, `finish` — max 1 per group).
   - **Live-Action-Only Optics**: Never pass `lens` looks (`24mm`-`macro`), photo `finish` looks (`film`/`phone`), or camera specs (`mm`, `f/stop`, `5600K`, shutter, ISO, `eyes directly to lens`) on 2D/3D stylized presets (`stylized-concept`, `illustration-story`, `storyboard`, `logo-brand`, `scientific-educational`) or animated/comic prompts. Direct 2D/3D framing with shot scale, angle, perspective, and craft medium only.
3. **Keep requests lean**: do not repeat fields already covered by `preset`, `looks`, `words`, `refs`, or `set`. Describe only subject, action, concrete setting, and material cues.
4. **Preview first if complex**: pass `dry_run: true` to inspect the compiled 14-field spec with 0 model calls.
5. **Generate vs Edit**:
   - New images (including style/subject ref-guided generations): `codex_image_generate`.
   - Modifying existing local images: `codex_image_edit` with `refs` (`Image 1` = edit target, preloaded via `view_image`; `compositing` requires >= 2 refs).
   - Default backend is always `api: "codex"` (ChatGPT subscription via `codex login`). Multiple accounts are supported via `codex_image_login` / `codex-image login [name]` and `codex_image_accounts` — generation automatically fails over to the next ready account when the active one hits its usage limit. Only pass `api: "openai"` when the user explicitly opts in to paid `OPENAI_API_KEY` usage.
6. **Quota & Visual QA**:
   - Inspect every saved PNG at 100% and thumbnail size; check `warnings[]` for `aspect_off: true` (>8% drift) or automatic account switches.
   - Iterate one detail at a time using `set` overrides or `codex_image_edit` instead of regenerating from scratch.
   - If `quota: true` (exit `5`) is returned after all accounts are exhausted, add another account with `codex-image login <name>` or stop retrying until `resets_at`.

Read the MCP resource `codex-image://guide` (or `docs/GUIDE.md`) for Look Bible and ingredient-first realism guidance.

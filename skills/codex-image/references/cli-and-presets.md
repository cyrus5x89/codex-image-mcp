# Codex Image CLI, Presets & Schema Reference

Canonical source of presets and look groups: `presets/image_presets.json`.

## 1. Built-in Presets (20 Total)

### Generate Presets (12)

| Slug | Default Aspect | Allowed Look Groups | Notes |
| :--- | :--- | :--- | :--- |
| `photorealistic-natural` | `3:2` | `lens`, `format`, `light`, `finish` | Candid / editorial photo |
| `product-mockup` | `1:1` | `lens`, `format`, `light`, `finish` | Clean product photography |
| `ads-marketing` | `4:5` | `lens`, `format`, `light`, `finish` | Campaign / ad visual; pass tagline via `words` |
| `ui-mockup` | `16:9` | `format` | Text-first; allows text without `words` |
| `infographic-diagram` | `4:5` | `format` | Text-first; pass exact labels verbatim |
| `scientific-educational` | `16:9` | `format` | Stylized 2D/3D optics guard applies; text-first |
| `productivity-visual` | `16:9` | `format` | Slide / workflow / matrix; text-first |
| `logo-brand` | `1:1` | *(none)* | Stylized optics guard applies; flat scalable mark |
| `illustration-story` | `3:2` | `format`, `light` | Stylized optics guard applies |
| `stylized-concept` | `16:9` | `format`, `light`, `finish` (`clay`/`clean` only) | Stylized optics guard applies |
| `historical-scene` | `16:9` | `lens`, `format`, `light`, `finish` | Anchor place and year |
| `storyboard` | `16:9` | `light` | 2x3 6-panel film sheet; stylized guard; text-first |

### Edit Presets (8 -- Require `refs`, `Image 1` = Edit Target)

| Slug | Min Refs | Allowed Look Groups | Notes |
| :--- | :--- | :--- | :--- |
| `text-localization` | 1 | *(none)* | Replace text only; keep layout and typography |
| `identity-preserve` | 1 | `light` | Lock face, body, hair, pose; change scene/outfit |
| `precise-object-edit` | 1 | *(none)* | Add, remove, or swap one named object |
| `lighting-weather` | 1 | `light` | Relight or change weather; lock geometry/framing |
| `background-extraction` | 1 | *(none)* | Genuine alpha cutout; no restyling or halos |
| `style-transfer` | 1 | `finish` | Transfer palette/texture/brushwork |
| `compositing` | 2 | `light` | `Image 1` = base target, `Image 2+` = inserts |
| `sketch-to-render` | 1 | `light`, `finish` | Keep sketch layout and perspective |

## 2. Orthogonal Look Groups (19 Looks, Max 1 Per Group)

| Group | Values |
| :--- | :--- |
| `lens` | `24mm`, `35mm`, `50mm`, `85mm`, `macro` |
| `format` | `ads` (`4:5`), `story` (`9:16`), `thumb` (`16:9`), `square` (`1:1`), `hero` (`16:9`) |
| `light` | `studio`, `golden`, `window`, `flash`, `night` |
| `finish` | `film` (Portra 400), `clean`, `phone` (UGC), `clay` (3D matte) |

**Live-Action-Only Optics Guard:** Stylized 2D/3D presets (`stylized-concept`, `illustration-story`, `storyboard`, `logo-brand`, `scientific-educational`) reject `lens` looks, `film`/`phone` finishes, and live-action camera terms (`50mm`, `f/2.8`, `5600K`, shutter, ISO, `eyes directly to lens`).

## 3. Canonical 14-Field Prompt Schema (`set` Keys)

`Use case`, `Asset type`, `Primary request`, `Input images`, `Scene/backdrop`, `Subject`, `Style/medium`, `Composition/framing`, `Lighting/mood`, `Color palette`, `Materials/textures`, `Text (verbatim)`, `Constraints`, `Avoid`.

- Unique unambiguous prefixes are accepted in `--set` / `set` (ambiguous prefixes fail fast).
- Omitting `words` on non-text-first generate presets appends `"no text in the image"` to `Constraints`.

## 4. CLI Usage & Flags (`codex-image` / `bun scripts/cli.mjs`)

```text
codex-image --list [--text]
codex-image doctor [--cwd <dir>] [--text]
codex-image config [--out <dir> | --reset] [--cwd <dir>] [--text]
codex-image login [name] [--device-auth] [--use] [--text]
codex-image accounts [list | use <name> | remove <name> | clear-cooldown [name]] [--text]
codex-image <preset> "<request>" [options]
```

Key options:
- `--look <list>`: comma-separated or repeated look slugs (max 1 per group).
- `--words <text>`: exact verbatim text to render.
- `--ref <path>`: local image path (repeatable; `Image 1` is edit target).
- `--set <Field=value>`: override one schema field (repeatable).
- `--n <1..6>`: variant count (default `1`; keep `1` to conserve quota).
- `--name <stem>`: plain filename stem (no `/`, `\`, `..`, spaces, or reserved names).
- `--out <dir>`: output directory override.
- `--account <name>`: pin a specific Codex account for one run (does not flip active account).
- `--cwd <dir>`: working directory for relative paths and Codex workspace sandbox.
- `--dry`, `--dry-run`: compile spec and return without calling Codex or OpenAI API.
- `--api <codex|openai>`: backend (`codex` default; `openai` opt-in paid API).
- `--model <id>`, `--quality <low|medium|high|auto>`, `--size <WxH|auto>`, `--background <transparent|opaque|auto>`: OpenAI API options (`--api openai` only).
- `--text`: human-readable output instead of JSON.

## 5. MCP Tool Mapping

| MCP Tool | CLI Equivalent |
| :--- | :--- |
| `codex_image_list` | `codex-image --list` |
| `codex_image_generate` | `codex-image <generate-preset> "<request>" ...` |
| `codex_image_edit` | `codex-image <edit-preset> "<request>" --ref <p1> ...` |
| `codex_image_config` | `codex-image config [--out <dir> \| --reset]` |
| `codex_image_doctor` | `codex-image doctor` |
| `codex_image_login` | `codex-image login [name] [--use]` |
| `codex_image_accounts` | `codex-image accounts [list\|use\|remove\|clear-cooldown]` |

## 6. Output Precedence, Hardening & Environment Variables

**Output folder precedence:** per-call `out`/`--out` > `CODEX_IMAGE_OUT_DIR` > saved `~/.config/codex-image-mcp/config.json` `out_dir` > `<cwd>/images`.

**Hardening guarantees:**
- Atomic claim of `<stem>.prompt.txt` (`O_CREAT | O_EXCL`); auto-versioning `-2`, `-3` and multi-variant `-v1`, `-v2`.
- Image verification requires valid PNG/JPEG/WebP header and `>= 10 KB`; unrecoverable stubs are deleted.
- Session-scoped recovery scans only UUID session IDs logged by the current invocation under `$CODEX_HOME/generated_images/<session_id>/`.
- Aspect QA sets `aspect_off: true` and appends a warning when actual aspect drifts `> 8%`.

| Environment Variable | Purpose |
| :--- | :--- |
| `CODEX_IMAGE_OUT_DIR` | Default output folder override (beats `config.json`) |
| `CODEX_IMAGE_CONFIG_PATH` | Override config file path (default `~/.config/codex-image-mcp/config.json`) |
| `CODEX_IMAGE_ACCOUNTS_DIR` | Override isolated accounts root (default `~/.config/codex-image-mcp/accounts`) |
| `CODEX_HOME` | Override default Codex home (default `~/.codex`) |
| `CODEX_IMAGE_CODEX_BIN` | Explicit path to `codex` binary |
| `CODEX_IMAGE_CODEX_MODEL` | Locked Codex agent model for built-in `image_gen` (default `gpt-6.2-sol`; rejects OpenAI Images API slugs like `gpt-image-*`, `chatgpt-image-*`, `dall-e-*`) |
| `CODEX_IMAGE_CODEX_TIMEOUT` | Codex timeout override in seconds (`1..899`, default `900`) |
| `CODEX_IMAGE_MAX_WORKERS` | Max concurrent variant workers (`1..3`, default `3`) |
| `OPENAI_API_KEY` | Opt-in paid OpenAI Images API key (`api="openai"` only) |
| `CODEX_IMAGE_OPENAI_MODEL` | Default OpenAI API model (default `gpt-image-2`) |
| `CODEX_IMAGE_OPENAI_URL` | Loopback-only test endpoint override (`127.0.0.1` / `localhost`) |
| `CODEX_IMAGE_RUNTIME_BIN` / `CODEX_IMAGE_NODE_BIN` | Explicit runtime path written by `setup.mjs` |

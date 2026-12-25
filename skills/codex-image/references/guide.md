# Codex Image Prompting & Visual QA Guide

This guide is served to MCP clients as `codex-image://guide`.

## 1. Keep Requests Lean (Do Not Duplicate Preset or Look Fields)

- `preset` already locks the use case, medium, and default aspect ratio (`photorealistic-natural`, `product-mockup`, `ads-marketing`, `identity-preserve`, `background-extraction`, `compositing`, ...).
- `looks` already lock `lens`, `format`, `light`, and `finish` (max one look per group so modifiers never contradict).
- `words` sets verbatim on-image typography; omit `words` on generate presets to automatically enforce `"no text in the image"`.
- `set` overrides individual schema lines (e.g. `Lighting/mood`, `Color palette`, `Avoid`) so you can iterate one detail at a time without rewriting the prompt.
- Write `request` cleanly: **subject + action/composition + concrete environment + key material cues** not already covered by `preset` and `looks`.

## 2. Look Bible for Multi-Image Series

Reuse one short Look Bible block verbatim across every frame in a series (only the action changes):

- **Camera lock**: same focal length, camera height, distance, and angle across the set.
- **Composition**: one winning subject on a third with intentional negative space.
- **Light lock**: same key direction, color temperature, contrast ratio, and time of day.
- **Hierarchy & depth**: foreground / midground / background separation; darker or softer background so the subject reads immediately at phone size.
- **Eyeline**: people look at their task, object, or scene partner -- not straight into the lens unless deliberately making a portrait or thumbnail.
- **Prop & character continuity**: pass character/object reference sheets (`refs`) on every frame where they reappear.

## 3. Ingredient-First Realism

Do not rely on text adjectives alone to mimic physical materials, human skin, or specific illustration brushwork:

- Feed 1:1 macro swatches or real reference photos via `refs` alongside the subject/scene ref, and map each ref's role in one line (`Image 1: base edit target; Image 2: matte ABS plastic surface texture`).
- For edits (`codex_image_edit`), `Image 1` is always the edit target and `Image 2+` are supporting references.
- Iterate **one targeted change at a time** via `set` overrides or an edit preset rather than regenerating from scratch.

## 4. Visual QA Before Delivery

- Open generated PNGs at 100% and at thumbnail/phone size -- file existence alone is not a pass.
- Check `warnings[]` for `aspect_off: true` (>8% aspect drift) and crop or regenerate when framing breaks.
- On `codex` quota exhaustion (`quota: true`, exit code `5`), stop retrying until `resets_at` (or explicitly opt into `api: "openai"` with `OPENAI_API_KEY` if the user approves paid API usage).

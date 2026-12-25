# codex-image-mcp

- Zero-dependency Bun/Node ESM MCP server (`scripts/mcp.mjs`) and CLI (`scripts/cli.mjs`) for OpenAI Codex built-in `image_gen` over ChatGPT subscription (no `OPENAI_API_KEY` required by default).
- Keep deterministic code in `scripts/` and `src/` (no duplicate scripts under `skills/`). Canonical prompting guide lives at `skills/codex-image/references/guide.md` (`codex-image://guide`).
- Multi-account failover profiles and auth state stay outside git; never log or commit tokens or session files.
- `setup.mjs` registers MCP, symlinks `~/.local/bin/codex-image`, and symlinks all 3 bundled skills (`codex-image`, `codex-image-login`, `codex-image-accounts`) for Antigravity, OpenCode, and Codex (`--dry-run`, `--check`, `--home <dir>`, `--all`).
- Verify changes: `bun run check`, `bun setup.mjs --dry-run`, and `agent-doctor --skill skills/codex-image --strict --json`.

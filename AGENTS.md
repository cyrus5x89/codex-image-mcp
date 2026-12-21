# codex-image-mcp

- Zero-dependency Node ESM MCP server (`scripts/mcp.mjs`) and CLI for OpenAI Codex built-in `image_gen` over ChatGPT subscription (no `OPENAI_API_KEY` required by default).
- Multi-account failover profiles and auth state stay outside git; never log or commit tokens or session files.
- `setup.mjs` registers MCP and symlinks bundled skills for 3 clients only: Antigravity, OpenCode, and Codex.
- Verify changes: `npm test` and `node setup.mjs --dry-run`.

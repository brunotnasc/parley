# Contributing to Parley

Thanks for contributing to Parley. Keep changes small, cross-platform (Windows, macOS, Linux), and aligned with Parley's zero-dependency architecture.

## Prerequisites

- **Node.js 24+**
- **Git**
- **OpenAI Codex CLI** (`npm i -g @openai/codex` and `codex login`) if you want to run live health checks against a real provider

## Local Development Setup

1. Clone the repository and link your live working tree into Antigravity (zero-copy development mode):
   ```bash
   node scripts/setup.mjs --link
   ```
   *(Pass `--dry-run` to preview changes, `--use-node-from-path` to emit `"node"` instead of an absolute binary path, or `--uninstall` to unregister.)*
2. Verify your registered launcher, environment, and MCP stdio handshake:
   ```bash
   node scripts/doctor.mjs
   ```
3. Run the unit and integration test suite:
   ```bash
   node --test tests/*.test.mjs
   ```
4. Verify the npm tarball allowlist and end-to-end packed-install lifecycle (staged install, `npx`-style source deletion durability, stripped GUI `PATH`, synthetic `parley_ask`, failure modes, and idempotent uninstall):
   ```bash
   node scripts/verify-pack.mjs
   ```
   *(Equivalently: `npm run setup -- --link`, `npm run doctor`, `npm test`, `npm run verify:pack`.)*

## Engineering Guidelines

- **Zero runtime dependencies:** Pure Node.js 24+ native ESM (`.mjs`) using built-in modules and `node:test`. Do not add runtime npm dependencies.
- **Thin provider wrappers:** Never read, store, log, or prompt for provider API keys. Delegate auth, model catalogs, sandboxing, and thread storage to each vendor CLI.
- **Hardcoded safety guardrails:** `parley_ask`, `parley_resume`, and `parley_review` must hardcode read-only flags in code. Write delegation belongs exclusively in `parley_edit_worktree` inside verified Parley-managed detached Git worktrees.
- **Cross-platform process safety:** Always spawn child processes with `shell: false`, pipe prompts over UTF-8 `stdin`, and resolve Windows `.cmd`/`.bat` shims via `src/utils/exec.mjs`.
- **Protocol stdio purity:** `src/mcp/server.mjs` owns `stdout` exclusively for JSON-RPC frames; write diagnostics to `stderr` only.
- **Repository hygiene:** Keep tracked files, docs, and fixtures free of secrets, hardcoded machine-specific paths, and generated `mcp_config.json` files. Use synthetic prompts and generic paths (such as `/workspace/example`) in test fixtures.
- **Schema & compatibility budget:** Keep the `tools/list` schema compact (verified by `tests/mcp-server.test.mjs`), preserve the public contracts documented in [docs/compatibility.md](docs/compatibility.md) (verified by `tests/contracts.test.mjs`), keep `hosts/antigravity/plugins/parley/plugin.json` version in sync with `package.json`, and keep `config.example.json` aligned with `DEFAULT_CONFIG`.
- **Changelog entries:** Add a concise entry under `## [Unreleased]` in [CHANGELOG.md](CHANGELOG.md) for user-visible changes, calling out any breaking changes and migration steps explicitly.

## Commit Style

- Default branch: `master`.
- Write plain imperative commit subjects without Conventional Commit prefixes (no `feat:`, `fix:`, `chore:`, or `docs:`), starting with a capitalized verb and omitting a trailing period (for example, `Add Codex auth status check`).

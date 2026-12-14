# Contributing to Parley

Please use [GitHub Issues](https://github.com/brunotnasc/parley/issues) for bug reports and feature proposals. Pull requests are limited to repository collaborators.

For security vulnerabilities, use [Private Vulnerability Reporting](SECURITY.md) instead of opening a public issue.

## Prerequisites

- **Node.js 24+**
- **Git**
- **OpenAI Codex CLI** (`npm i -g @openai/codex` and `codex login`) if you want to run live health checks against a real provider

## Local Development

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

## Repository Conventions

- **Architecture & safety:** Pure Node.js 24+ native ESM with zero runtime dependencies, `shell: false` + UTF-8 `stdin` piping, hardcoded read-only flags on consultation/review tools, and `stdout` reserved exclusively for JSON-RPC frames. See [AGENTS.md](AGENTS.md), [docs/architecture.md](docs/architecture.md), and [docs/security.md](docs/security.md).
- **Compatibility & manifests:** Preserve the public contracts in [docs/compatibility.md](docs/compatibility.md) (verified by `tests/contracts.test.mjs`), keep `hosts/antigravity/plugins/parley/plugin.json` in lockstep with `package.json`, keep `config.example.json` aligned with `DEFAULT_CONFIG`, and record user-visible changes under `## [Unreleased]` in [CHANGELOG.md](CHANGELOG.md).
- **Commits:** Default branch `master`; use plain imperative commit subjects without Conventional Commit prefixes, starting with a capitalized verb and omitting a trailing period (for example, `Add Codex auth status check`).

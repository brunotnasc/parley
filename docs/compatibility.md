# Compatibility & Versioning Policy

Parley is distributed as a CLI, stdio MCP server, and host plugin toolkit (`@brunotnasc/parley`), not as an imported JavaScript library. This document defines which surfaces are covered by Parley's compatibility promises, how version numbers work, and how to downgrade safely if needed.

## Public Compatibility Surfaces

| Surface | Covered Contract | Explicitly Internal (No SemVer Guarantee) |
| :--- | :--- | :--- |
| **CLI** | `parley` and `parley-mcp` binaries, documented subcommands and flags, exit codes (`0` vs. non-zero), and top-level keys of `parley doctor --json` | Human-readable console prose and layout |
| **MCP Wire Protocol** | Dual-era stdio JSON-RPC 2.0 negotiation (`2025-11-25`, `2026-07-28`), tool names, required and optional input parameters, `parley_providers` JSON fields (including additive `continuity` and `configuredDefaults`), and job result framing (including `BATCH_JOB_DELIMITER` and additive `continuity`, `route`, `errorCode`, `processExecuted`, and diagnostics-only `errorEvidence`) | Deep imports under `src/**/*.mjs`, internal helper exports, unlisted diagnostic prose |
| **Configuration & Environment** | Documented `~/.parley/config.json` keys, defaults, precedence, and config trust boundary; `PARLEY_CONFIG`, `PARLEY_DEPTH`, and `PARLEY_EXTRA_PATH` semantics | Undocumented config keys and internal loader helpers |
| **Persisted Local State & Plugin** | `~/.parley/registration.json` (`schemaVersion` compatibility and fail-closed refusal on unknown future schemas), `~/.parley/releases/` ownership, `~/.gemini/config/plugins.json` preservation of unrelated entries, and Antigravity plugin/skill identifiers (`parley`, `council`) | Release directory hash algorithm and temporary lockfile names |
| **Runtime Floor & Safety Invariants** | Node.js `>=24.0.0` on Windows, macOS, and Linux; hardcoded read-only mode on `parley_ask`, `parley_resume`, and `parley_review`; detached Git worktree confinement on `parley_edit_worktree`; preserving `~/.parley/config.json` and managed Git worktrees during `parley uninstall` | Upstream vendor CLI flags and internal JSONL event layouts |

## Semantic Versioning (`0.x` and `1.0+`)

Parley follows [Semantic Versioning 2.0.0](https://semver.org/) with explicit pre-`1.0` rules so early adopters know what each upgrade can change:

- **Patch (`0.Y.Z` → `0.Y.(Z+1)`):** Backward-compatible bug fixes, cross-platform/parser hardening, and documentation or skill clarifications. Safe to upgrade without changing config or workflows.
- **Minor (`0.Y.Z` → `0.(Y+1).0`):** New backward-compatible features and any deliberate pre-`1.0` breaking changes.
  - Ordinary removals or renames of public CLI flags, config keys, or MCP parameters are announced at least one release ahead (under **Deprecated** in `CHANGELOG.md`) and removed only at a minor boundary with migration instructions.
  - Safety guardrails (read-only enforcement, delegation depth ceiling, worktree confinement, config trust boundary) are never weakened in a patch release.
- **Prereleases (`X.Y.Z-alpha.N`, `X.Y.Z-beta.N`, `X.Y.Z-rc.N`):** Published exclusively under the npm `next` dist-tag (never `latest`) during active prerelease cycles. Opt in explicitly via `npx @brunotnasc/parley@next setup`. Once a stable release supersedes the prerelease on `next`, the release workflow attempts to remove the `next` dist-tag automatically until the next prerelease cycle begins.
- **Lockstep package and plugin versions:** `package.json`, `hosts/antigravity/plugins/parley/plugin.json`, and Git release tags (`vX.Y.Z`) always share the same version.

### `1.0.0` Graduation Criteria

Parley will cut `1.0.0`—and commit to strict SemVer (`MAJOR` for breaking changes, `MINOR` for backward-compatible features, `PATCH` for fixes)—once:

1. At least **two distinct external vendor CLI adapters** ship end-to-end, confirming that MCP schemas, provider capabilities, and configuration do not encode single-vendor assumptions.
2. **Cross-version upgrades** (`previous -> candidate` `setup`, `doctor`, and `uninstall`) are verified automatically across Windows, macOS, and Linux.
3. The documented MCP, CLI, config, environment-variable, and receipt contracts hold stable across consecutive `0.x` minor releases.

## Upgrading & Rolling Back

- **Upgrade to latest:**
  - Via `npx`: run `npx @brunotnasc/parley@latest setup`, verify with `npx @brunotnasc/parley@latest doctor`, and reload Antigravity.
  - Via global install: run `npm i -g @brunotnasc/parley@latest && parley setup`, verify with `parley doctor`, and reload Antigravity.
- **Pin or roll back to a previous version:** Because staged releases are immutable snapshots under `~/.parley/releases/<version>-<hash>/`, you can switch back to any prior compatible release at any time:
  ```bash
  npx @brunotnasc/parley@<version> setup
  ```
  Then reload Antigravity. If a newer Parley release ever introduces an incompatible `~/.parley/registration.json` `schemaVersion`, older CLIs refuse to overwrite or delete state rather than corrupting your installation.

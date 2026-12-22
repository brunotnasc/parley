# Changelog

All notable user-visible changes to Parley are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and Parley follows the versioning rules in [docs/compatibility.md](docs/compatibility.md).

## [Unreleased]

## [0.1.1] - 2026-12-22

### Changed
- Standardized pre-dispatch intent announcements in the Antigravity `parley` and `council` skills and added compact Council Round 1 seat roster tables ([docs/council-protocol.md](docs/council-protocol.md)).
- Delegated session ID reservation normalization to provider adapters (`normalizeSessionId`), scoping case-insensitive UUID folding to OpenAI Codex CLI while preserving case-sensitive session IDs for other providers.
- Documented the Windows PowerShell `npx.cmd` workaround in [README.md](README.md).

### Fixed
- Hardened concurrent turn isolation with multi-owner emitted-session tracking, fail-closed handling for unresolved session normalization errors, and pre-handoff ownership revalidation across `parley_resume` and `parley_edit_worktree` (including pre-spawn worktree rollback on mid-preparation conflicts).

## [0.1.1-rc.1] - 2026-12-22

### Changed
- Standardized pre-dispatch intent announcements in the Antigravity `parley` and `council` skills and added compact Council Round 1 seat roster tables ([docs/council-protocol.md](docs/council-protocol.md)).
- Delegated session ID reservation normalization to provider adapters (`normalizeSessionId`), scoping case-insensitive UUID folding to OpenAI Codex CLI while preserving case-sensitive session IDs for other providers.
- Documented the Windows PowerShell `npx.cmd` workaround in [README.md](README.md).

### Fixed
- Hardened concurrent turn isolation with multi-owner emitted-session tracking, fail-closed handling for unresolved session normalization errors, and pre-handoff ownership revalidation across `parley_resume` and `parley_edit_worktree` (including pre-spawn worktree rollback on mid-preparation conflicts).

## [0.1.0] - 2026-12-13

### Added
- Public zero-dependency `@brunotnasc/parley` npm package exposing `parley` (`setup`, `doctor`, `uninstall`, `mcp`) and `parley-mcp` CLIs on Node.js `>=24.0.0`.
- Dual-era stdio MCP server (`2025-11-25` and `2026-07-28`) with 7 tools (`parley_providers`, `parley_ask`, `parley_resume`, `parley_review`, `parley_edit_worktree`, `parley_job_status`, `parley_job_cancel`), hybrid sync/async jobs, and cancellation support.
- OpenAI Codex CLI provider adapter with hardcoded read-only execution (`-s read-only`, `approval_policy="never"`), passive local `authStatus` detection, and UTF-8 `stdin` prompt piping.
- Stateless Parley-managed detached Git worktree provisioning, validation, continuation, and pre-spawn rollback for `parley_edit_worktree`.
- Antigravity plugin bundle (`parley` and `council` skills) with immutable `~/.parley/releases/<version>-<hash>/` staging, versioned `~/.parley/registration.json` (`schemaVersion: 1`) with fail-closed unknown-schema handling, durable `~/.parley/config.json`, `PARLEY_EXTRA_PATH` GUI fallback discovery, and launcher-verified `parley doctor`.
- Public compatibility and versioning policy ([docs/compatibility.md](docs/compatibility.md)) and automated contract/packed-install verification across Linux, macOS, and Windows.

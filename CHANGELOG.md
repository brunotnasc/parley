# Changelog

All notable user-visible changes to Parley are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and Parley follows the versioning rules in [docs/compatibility.md](docs/compatibility.md).

## [Unreleased]

### Changed
- Surfaced Parley-configured external defaults (`configuredDefaults` from `parley_providers`) in the Antigravity `parley` and `council` skills and [docs/council-protocol.md](docs/council-protocol.md), replacing stale wording and aligning Council Round 3 `(requested)` reconciliation.

### Fixed
- Normalized lowercase Windows drive letters on Codex CLI `cwd` and `-C` invocations (drive-rooted and `\\?\`/`\\.\` device paths) to work around case-sensitive hook trust lookups (`openai/codex#68301`).

## [0.2.0] - 2026-12-23

### Added
- Authoritative per-operation adapter declarations (`operations`, `nativeLinks`, `configuredDefaults`) derived from a single source of truth and deep-frozen at registration, surfaced in `parley_providers` as additive `continuity` (companion eligibility and native-link metadata) and `configuredDefaults` (`model`, `reasoningEffort`, `profile` from Parley config).
- Strict three-state session identity verification (requested vs. observed vs. verified `sessionId`) with self-describing completed `continuity: { operation, confirmed, resumable }`, failure `errorCode` (`session_identity_unconfirmed`, `session_identity_mismatch`), `processExecuted`, and effective per-job `route` metadata.
- Synchronous pre-reservation native reference parsing supporting strict lowercase `codex://threads/<uuid>` URIs on read-only `parley_resume` while rejecting native URIs on writable `parley_edit_worktree` calls before Git or worktree allocation.
- Streaming writer-lock and SQLite contention classification (`vendor_active_writer`, `sqlite_busy`, `unknown`) alongside structured pre-job `errorCode`s (`parley_session_locked`, `parley_worktree_locked`, `invalid_session_reference`, `session_uri_not_allowed`, `session_provider_conflict`) and diagnostics-only `errorEvidence` (preserving `status: "error"` vs. `status: "failed"`).

### Changed
- Tightened OpenAI Codex CLI session handling to require canonical UUIDs on both continuation inputs (bare thread names are no longer accepted on `parley_resume`) and authoritative `thread.started` outputs, and required authoritative confirmation on Codex `ask` and Form 1 `worktreeEdit` creations. Optional `parley_review` identity remains non-blocking (`sessionId: null`, `resumable: false`, warning on malformed or contradictory evidence).
- Rejected whitespace-only `model`, `reasoningEffort`, and `profile` overrides on Codex invocations instead of silently suppressing inherited defaults.
- Hardened `ProviderRegistry.detectAll()` to allowlist and validate only runtime health fields from `detect()`, failing closed on malformed payloads or unrecognized `authStatus` while keeping declared adapter metadata authoritative.

### Fixed
- Deferred `spawnProcess()` settlement on post-spawn `child.error` events until `close` so stdio readers drain before releasing reservations, and permanently closed reservations on `releaseAll()`.
- Separated `finishedAt`, `processSettled`, and `settledAt` in `JobManager` so `cancel()` always honors its 2-second settlement grace wait, unsettled `terminationPending` jobs are never pruned while still holding locks, and lingering jobs receive a full post-settlement retention window.
- Contained streaming stdout/stderr parser exceptions, capped per-turn session reservation keys at 32 (escalating overflow and invalid authoritative identity events to provider-wide unresolved locks until settlement), and preserved structured `errorCode`/`errorReason` values across Form 3 pre-spawn rollback warnings.
- Replaced `in` checks with `Object.hasOwn()` in MCP tool argument validation (`validateToolArguments`) to reject inherited prototype property names such as `__proto__`, `constructor`, and `toString` across both MCP protocol eras.

## [0.1.1] - 2026-12-22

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

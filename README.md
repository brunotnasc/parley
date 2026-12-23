# <img src="hosts/antigravity/plugins/parley/assets/logo.svg" alt="Parley" width="36" height="36" align="absmiddle" /> Parley

**Parley** is a lightweight, zero-dependency toolkit for **cross-vendor agent collaboration**. It lets your primary coding agent (starting with **Antigravity**) get independent perspectives from models built by *other vendors*, hold multi-turn threads with them, request native code reviews, delegate isolated worktree edits, and convene structured **Agent Councils** — without you manually summarizing context and copy-pasting between apps.

Parley has two layers:

- **Protocol & host skills** ([`parley`](hosts/antigravity/plugins/parley/skills/parley/SKILL.md), [`council`](hosts/antigravity/plugins/parley/skills/council/SKILL.md), [council protocol](docs/council-protocol.md)) decide *who* answers. A seat is a **vendor × runtime** pair: either **host-native** (a fresh session inside your ADE, when the host can guarantee read-only isolation and a known vendor) or **external** (a vendor CLI such as **OpenAI Codex CLI**, with **Claude Code** and **Antigravity CLI** planned).
- **MCP server** (`src/mcp/`, `src/providers/`) is a thin, passive bridge for the external CLI runtime plus trusted config and execution metadata. It contains no routing or council-quorum logic.

> **Who vouches for a guarantee:** for external CLIs, Parley hardcodes read-only flags in code. A Markdown skill cannot make an arbitrary host session read-only; it can only choose a host mechanism that enforces it or decline that route.

## Examples

Once the plugin is enabled, you stay in your primary coding agent (such as **Antigravity**) and prompt it normally. The plugin bundles two skills — [`parley`](hosts/antigravity/plugins/parley/skills/parley/SKILL.md) (direct delegation and safety guardrails) and [`council`](hosts/antigravity/plugins/parley/skills/council/SKILL.md) (3-round blind Agent Council orchestration) — which load automatically from natural prompts or when referenced by name. Both use the MCP server for delegation policy checks and external CLI operations.

### 1. Read-Only Second Opinion & Multi-Turn Follow-Up (`parley` skill)

> **You:** "Ask Codex to inspect `src/auth/tokens.ts` for race conditions in token refresh."

1. Your agent checks that `parley_providers` succeeds with `delegationAllowed: true`, briefly tells you what it is about to ask and which qualified route it will use (for example, *"I'll ask **Codex CLI** (OpenAI, expected) to inspect `src/auth/tokens.ts` for token-refresh race conditions."*), and calls `parley_ask({ provider: "codex", cwd, prompt })`.
2. Parley runs `codex exec -s read-only -C <cwd> --json -` with the prompt piped via `stdin`, waiting up to `45s` for an inline reply (longer reasoning turns automatically return a `jobId` to poll via `parley_job_status` instead of timing out).
3. You get back Codex's analysis and a `sessionId`. On a follow-up (*"Ask Codex whether a single-flight promise cache would break retryable 401s"*), your agent calls `parley_resume({ provider: "codex", sessionId, cwd, prompt })` and replays any explicit `model`, `reasoningEffort`, and `profile` overrides from the first call to continue the same read-only thread.

### 2. Blind Agent Council (`council` skill)

> **You:** "Convene an Agent Council on whether to move background jobs from Redis queues to Postgres `SKIP LOCKED`."

1. **Verify and announce the roster:** A formal council needs **at least two distinct, identifiable model vendors** (one seat per vendor, Chair excluded). Once checks pass, the Chair states the council's purpose and lens alongside a compact planned-roster table (seat, agent/runtime, qualified vendor, and model/effort) and proceeds immediately. If delegation is not confirmed allowed (`delegationAllowed: false`, or the policy check itself fails) or fewer than two vendors qualify, it stops before launching anything and says why.
2. **Freeze one neutral prompt:** Your live conversation acts as a neutral **Chair**, framing the problem and constraints once without signaling a preferred answer.
3. **Parallel blind pass (Round 1):** The Chair dispatches independent, read-only, fresh-context seats simultaneously using that exact prompt, so no seat sees the prior conversation or peer replies.
4. **Optional cross-examination (Round 2):** If seats materially disagree or surface different risks, each is resumed with a brief summary of the opposing view (capped at 1 round).
5. **Chair synthesis (Round 3):** You receive a compact, attributed summary — a reconciled **Council Roster** table (matching Round 1 plus Round 2 status, with disclosure notes if any seat failed or ran unverified), **Consensus**, **Key Disagreements & Trade-offs**, and a **Recommended Decision**. If a seat is lost mid-run and fewer than two vendors remain, results are reported as individual consultations rather than a council.

### 3. Native Code Review & Explicit Worktree Edits (`parley` skill)

> **You:** "Have Codex review my branch changes against `main`."

- Calls `parley_review({ cwd, scope: "base", target: "main" })`, running Codex's native read-only review (`codex exec -s read-only ... review --base main`) directly against your Git diff (also supports `uncommitted`, `commit`, and `custom` review instructions).

> **You:** "Delegate the parser refactor to Codex in an isolated worktree."

- Only when you explicitly request edits, your agent calls `parley_edit_worktree({ cwd, prompt })`, creating a detached linked Git worktree at `cwd`'s committed `HEAD` under Parley's managed `worktreeRoot` (leaving your active working tree untouched) and returning `worktreePath`, `baseCommit`, and `sessionId`.
- To iterate on edits in that same worktree while keeping Codex's conversation context, your agent calls `parley_edit_worktree({ cwd, sessionId, worktreePath, prompt })`. To continue a thread in a brand-new worktree at current `HEAD` (for example after merging/discarding an earlier worktree, or promoting a read-only `parley_ask` analysis thread into an explicit edit), pass `freshWorktree: true` instead of `worktreePath`. For read-only follow-up questions about the worktree's changes, use `parley_resume({ cwd: worktreePath, sessionId, prompt })`.

## Design Principles

- **Vendor Diversity First:** Models from the same vendor tend to reason alike. Councils require two distinct vendors, and a second opinion should come from a different vendor than the one you are already talking to.
- **One Routing Rule:** Delegation policy and safety first, then explicit user intent *among eligible routes*, then trusted `preferredRuntime`, then **host-native first** — the same rule for `parley` and `council`, so data never silently moves to a different runtime between skills.
- **Thin & Composable:** Wraps native vendor CLIs (`codex`, later `claude`, `agy`) instead of rebuilding a monolithic runtime. Each CLI keeps its own local login, config, sandbox, and session persistence.
- **Safe by Default (Enforced in Code):** Read-only consultation (`parley_ask`), thread continuation (`parley_resume`), and code review (`parley_review`) hardcode read-only sandbox flags. Write-enabled delegation lives in a separate explicit tool (`parley_edit_worktree`) that enforces Git worktree isolation.
- **Hybrid Sync/Async Jobs:** Calls wait up to `45s` (configurable) so quick queries finish in one tool turn, then automatically return a `jobId` without killing long-running reasoning turns. Parallel council fan-out uses `async: true`.
- **Zero Runtime Dependencies:** Pure Node.js 24+ native ESM stdio JSON-RPC 2.0 MCP server and built-in `node:test` test suite.

## Requirements

- **Node.js 24+**
- **OpenAI Codex CLI** installed and authenticated (for external consultations and Antigravity councils):
  ```bash
  npm i -g @openai/codex
  codex login
  ```
  *(Parley never reads, stores, or prompts for API keys; each external CLI keeps its own native login.)*
- **Git** (optional for `parley_ask` / `parley_resume`; required for `parley_review` and `parley_edit_worktree`)

## Quick Start (Antigravity — Windows, macOS & Linux)

### Option A: Zero-install via `npx`

```bash
npx @brunotnasc/parley setup
npx @brunotnasc/parley doctor
```

- **Upgrade or switch versions:** run `npx @brunotnasc/parley@latest setup` and reload Antigravity.
- **Uninstall:** run `npx @brunotnasc/parley uninstall`.

> **Windows PowerShell note:** If PowerShell blocks `npx.ps1` with *"running scripts is disabled on this system"*, run `npx.cmd @brunotnasc/parley setup` (and `npx.cmd @brunotnasc/parley doctor`), use Command Prompt, or enable local scripts once with `Set-ExecutionPolicy -Scope CurrentUser RemoteSigned`.

### Option B: Global install via `npm`

```bash
npm i -g @brunotnasc/parley
parley setup
parley doctor
```

- **Upgrade:** `npm i -g @brunotnasc/parley@latest && parley setup`, then reload Antigravity.
- **Uninstall:** `parley uninstall` (and optionally `npm uninstall -g @brunotnasc/parley`).

### Activate & Verify in Antigravity

1. `setup` stages an immutable Parley release under `~/.parley/releases/<version>-<hash>/` (so clearing an `npx` cache never breaks your setup), captures durable tool bin directories in `PARLEY_EXTRA_PATH` for GUI launches, and registers the plugin in `~/.gemini/config/plugins.json`.
2. Open Antigravity **Customizations → Installed**, confirm **Parley** is enabled, and reload Antigravity after initial setup or upgrades.
3. Try a direct sanity check or a blind Agent Council using natural prompts:
   - **Direct check:** *"Use Parley to ask Codex to reply with the word ready."*
   - **Agent Council:** *"Convene an Agent Council on whether to store local CLI state in SQLite or JSON files."*

> **Uninstalling cleanly:** Use `parley uninstall` (or `npx @brunotnasc/parley uninstall`) instead of relying only on Antigravity's **Remove** button. `parley uninstall` removes the plugin entry from `~/.gemini/config/plugins.json`, deletes `~/.parley/registration.json`, and cleans up Parley-managed releases under `~/.parley/releases/` while preserving `~/.parley/config.json` and your managed Git worktrees.

## Optional Local Configuration

By default, Parley inherits each provider CLI's native configuration (such as `~/.codex/config.toml`). To set optional machine-local defaults that persist across upgrades and uninstalls:

1. Create `~/.parley/config.json` using [`config.example.json`](config.example.json) as a template.
2. Adjust defaults such as `defaultWaitMs`, `defaultStatusWaitMs`, `providers.codex.model`, or `providers.codex.reasoningEffort`.

Per-call tool parameters override `~/.parley/config.json`, which overrides the provider CLI's native defaults. Local development checkouts (`--link`) fall back to `<installRoot>/local/config.json` only when `~/.parley/config.json` does not exist; legacy clone users moving to staged installs can pass `--migrate-config` to `setup` to copy `local/config.json` into `~/.parley/config.json`.

### Routing & Worktree Preferences

| Setting | Values | Default | Purpose |
| :--- | :--- | :--- | :--- |
| `preferredRuntime` | `"host-native"`, `"external"` | `"host-native"` | Tie-breaker when the same vendor is reachable both inside the host and through an external CLI. Explicit requests ("use Codex CLI", "use separate runtimes") take precedence among eligible routes, but never override delegation policy, safety, or the runtime that owns an existing thread. Parley only *surfaces* this value via `parley_providers`; host skills apply it. |
| `worktreeRoot` | Path string or `null` | `null` | Base directory for Parley-managed detached Git worktrees. When `null`, defaults outside both inspected workspaces and Parley releases (`%LOCALAPPDATA%\parley\worktrees` on Windows; `${XDG_STATE_HOME:-~/.local/state}/parley/worktrees` on macOS/Linux). Relative paths resolve against `~/.parley` when loaded from `~/.parley/config.json` (or `<installRoot>` otherwise); drive-relative Windows paths are rejected. |
| `worktreeWarnThreshold` | Non-negative integer | `10` | Emits a non-fatal warning when newly creating a worktree if more than this many Parley-managed worktrees exist under `worktreeRoot`. Set `0` to disable warnings. |

**Trust boundary:** Parley never discovers config through the working directory or a tool call's `cwd`. It reads only `PARLEY_CONFIG` when set (empty `""` loads no file; a non-empty path to a missing file fails visibly; relative paths resolve against the installation root and drive-relative Windows paths are rejected), or `~/.parley/config.json` falling back to `<installRoot>/local/config.json` only when `~/.parley/config.json` does not exist. Resolution is **not a containment check**: whoever configures the host must point `PARLEY_CONFIG` at a trusted file, never at one inside the repository being inspected.

## MCP Tools

| Tool | Mode | Purpose |
| :--- | :--- | :--- |
| `parley_providers` | Local check | Lists registered providers (with `defaultVendor`, `continuity`, and `configuredDefaults`), CLI versions, availability, capabilities, delegation status, and the trusted `preferredRuntime` setting. |
| `parley_ask` | Read-only | Initial consultation with an external provider; returns verified `sessionId`, `continuity`, `route`, and `response` (or `jobId`, where running creation IDs are provisional until completion). |
| `parley_resume` | Read-only | Continues a prior resumable thread (`continuity.resumable: true`) in read-only mode for follow-ups or council rebuttals. Codex accepts canonical UUIDs or strict lowercase `codex://threads/<uuid>` URIs (bare thread names are rejected). |
| `parley_review` | Read-only | Runs native code review (`uncommitted`, `base`, `commit`, or `custom` scope). Returns `continuity.resumable: false`; start a fresh call with context rather than resuming a review thread. |
| `parley_edit_worktree` | Isolated Git worktree | Explicit delegated edits in a Parley-managed detached Git worktree (`{ cwd, prompt }` to create; `{ cwd, sessionId, worktreePath, prompt }` to continue; `{ cwd, sessionId, freshWorktree: true, prompt }` for a fresh `HEAD` worktree; Codex continuations require bare canonical UUIDs and reject native URIs). |
| `parley_job_status` | Local check | Polls or waits (`30s` default) on a single `jobId` or batch `jobIds`. |
| `parley_job_cancel` | Local control | Gracefully terminates an active background job (`jobId`). |

## Worktree Lifecycle & Manual Cleanup

Parley creates detached linked Git worktrees under `worktreeRoot` (by default `%LOCALAPPDATA%\parley\worktrees` on Windows or `${XDG_STATE_HOME:-~/.local/state}/parley/worktrees` on macOS/Linux). Parley auto-removes a newly allocated worktree only on confirmed pre-spawn failures; once a provider CLI spawns, the checkout stays on disk for inspection until you or your host remove it.

- **List worktrees for a repository:**
  ```bash
  git worktree list
  ```
- **Inspect changes before deleting** (check uncommitted/untracked files, review diffs, and check the full detached commit range since `baseCommit`, since a detached worktree can hold the only reference to a commit):
  ```bash
  git -C "<worktreePath>" status --short
  git -C "<worktreePath>" diff
  git -C "<worktreePath>" log --oneline <baseCommit>..HEAD
  ```
- **Remove a worktree and reclaim disk space:**
  ```bash
  git worktree remove "<worktreePath>"
  # Or when explicitly discarding uncommitted changes:
  git worktree remove --force "<worktreePath>"
  ```
- **Clean up stale metadata or orphaned folders:**
  - If you deleted a worktree directory manually outside Git, preview stale metadata with `git worktree prune --dry-run --verbose` in the main repository first, and run `git worktree prune` only after confirming every listed entry is intended for removal (unrelated unlocked worktrees on temporarily disconnected drives can also be pruned). *(Note: `git worktree prune` does **not** delete existing directories or reclaim disk space.)*
  - If the original repository was already deleted, you can remove the orphaned folder inside `worktreeRoot` directly.

## Known Limitations & Troubleshooting

- **GUI `PATH`, Node version managers, or signed-out provider CLIs:** GUI-launched Antigravity sessions often inherit a minimal `PATH` that misses shell-profile directories (`nvm`, `fnm`, `volta`, `mise`, Homebrew, npm global bin). `parley setup` pins the active `node` path and appends safe tool directories via `PARLEY_EXTRA_PATH` in `mcp_config.json`. If you later upgrade/remove that Node version, move `codex`, or sign out, run `parley doctor` (or `npx @brunotnasc/parley doctor`) for an exact diagnosis (`stale-node`, missing CLI, or `unauthenticated`), then re-run `parley setup` or `codex login`.
- **Concurrent Codex CLI sessions on Windows (`~/.codex` SQLite state):** Codex CLI 0.174+ stores local session state and logs in SQLite WAL databases under `CODEX_HOME` (default `~/.codex`), so an open interactive `codex` TUI does **not** automatically block `codex exec`. However, heavy simultaneous writes from overlapping Codex sessions or parallel `codex` jobs on Windows can occasionally trigger SQLite lock contention (`database is locked`).
  - **When to isolate:** If `parley_job_status` (`diagnostics: true` -> `stderrTail`) or a failed job reports `database is locked`, close concurrent Codex CLI/Desktop instances, reserve parallel `async: true` fan-out for distinct providers, or isolate `CODEX_HOME` per concurrent Codex process.
- **`waitMs` is a response window, not a hard timeout:** When a long reasoning turn outlasts `waitMs` (default `45s`), Parley keeps the process running in the background and returns compact JSON `{ status: "running", jobId, provider, mode, elapsedMs, lastEvent }` for polling via `parley_job_status` (pass `diagnostics: true` to inspect `timings`, `recentEvents`, and `stderrTail`; completed jobs also add `stats`).

## Compatibility & Versioning

Parley follows Semantic Versioning with explicit pre-`1.0` rules: **`0.Y.PATCH`** releases contain backward-compatible fixes only, **`0.MINOR.0`** releases ship new features and any deliberate pre-`1.0` breaking changes (with migration notes in [CHANGELOG.md](CHANGELOG.md)), and prereleases publish under the npm `next` dist-tag (`npx @brunotnasc/parley@next setup`). You can pin or roll back to any compatible version via `npx @brunotnasc/parley@<version> setup` followed by reloading Antigravity. See [docs/compatibility.md](docs/compatibility.md) for the full compatibility surface matrix and `1.0.0` graduation criteria.

## Documentation

- [Architecture](docs/architecture.md)
- [Agent Council Protocol](docs/council-protocol.md)
- [Security & Isolation Model](docs/security.md)
- [Compatibility & Versioning Policy](docs/compatibility.md)
- [Security Policy](SECURITY.md)
- [Changelog](CHANGELOG.md)
- [Reporting issues and local development](CONTRIBUTING.md)

## License

[MIT](LICENSE)

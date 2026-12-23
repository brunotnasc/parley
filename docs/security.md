# Security & Isolation Model

Parley enforces safety guardrails in code rather than relying solely on prompt instructions.

## 1. Zero Credentials in Parley

- Parley never reads, stores, logs, or accepts provider API keys or auth tokens.
- Every external CLI uses its own native local authentication (for example, `codex login`).

## 2. Hardcoded Sandbox Enforcement

| MCP Tool | Enforced Mode | Code Guardrails |
| :--- | :--- | :--- |
| `parley_ask` | Read-only | Hardcodes `-s read-only -c approval_policy="never"`; blocks protected policy namespaces (`sandbox_mode`, `sandbox_permissions`, `sandbox_workspace_write`, `approval_policy`, `approvals_reviewer`, `permissions`, plus dotted children) via `extraConfig`; rejects unknown tool parameters via strict JSON schema validation. |
| `parley_review` | Read-only | Hardcodes `-s read-only -c approval_policy="never"`; verifies `cwd` is inside a Git repository before spawning; blocks protected policy namespaces via `extraConfig`; enforces Codex CLI mutual exclusion between native git scope flags and custom instructions. |
| `parley_resume` | Read-only | Hardcodes `-s read-only -c approval_policy="never"`, parses native references synchronously before reservation (rejecting control characters before ASCII-space stripping, Unicode outer whitespace, foreign URI schemes, and malformed URIs; Codex accepts bare canonical UUIDs or strict lowercase `codex://threads/<uuid>` URIs and rejects bare thread names), validates `sessionId` against leading-`-` flag injection, inserts `--` before `sessionId`, and blocks protected policy namespaces via `extraConfig`. Allowed on edit sessions for read-only inspection (pass `worktreePath` as `cwd`; note: resuming may update the external CLI's saved thread metadata). Shares in-memory session reservations with `parley_edit_worktree` within a server process. |
| `parley_edit_worktree` | Parley-managed detached Git worktree | Verifies `cwd` is a Git repository with a valid `HEAD`; audits untrusted repo-local and worktree-scoped Git config (including `--includes`, `includeIf.*`, Git 2.55+ config-defined `hook.*`, `filter.*.(smudge|clean|process)`, `core.fsmonitor`, `core.sshCommand`, `core.askPass`, and `diff.*.textconv`) before running `git worktree add --detach` with neutralized hooks/filters/submodules; enforces protected placement checks (before and after `mkdir`) outside all registered checkouts, `.git` dirs, and the Parley install root; validates bidirectional `.git` ↔ `gitdir` links and `detached === true` on reuse; rejects native thread URIs before Git/worktree allocation; hardcodes `-s workspace-write -C <worktreePath> -c approval_policy="never" -c sandbox_workspace_write.writable_roots=[] -c sandbox_workspace_write.exclude_tmpdir_env_var=true -c sandbox_workspace_write.exclude_slash_tmp=true` (never `--dangerously-bypass-approvals-and-sandbox`), requires canonical UUID `sessionId` with `--` separator on Codex continuations, and blocks protected policy namespaces via `extraConfig`. Future providers must verify actual write confinement before enabling `worktreeEdit` or `worktreeResume`. |

### Verified Codex Worktree Write Confinement (`codex-cli 0.174.0`, Windows)

Disposable-repository probes verified that `codex exec -s workspace-write -C <worktreePath>` with `writable_roots=[]`, `exclude_tmpdir_env_var=true`, and `exclude_slash_tmp=true` (fresh, resumed, post-read-only `parley_resume`, resumed in a fresh worktree after deleting the prior worktree directory, and sibling temp directories under `%TEMP%`) allows writes inside `<worktreePath>` while denying writes with `EPERM` to:
- the primary repository working tree and sibling managed worktrees,
- the worktree `.git` pointer file and worktree admin directory (`.git/worktrees/<name>`), and
- shared repository `.git/refs/heads/*`, `.git/config`, and `.git/hooks/*`.

Because `.git` and the worktree admin dir are read-only inside Codex's Windows sandbox, delegated edits remain uncommitted for host review and integration. The Codex adapter currently exposes `worktreeEdit` and `worktreeResume` across supported platforms using `-s workspace-write -C <worktreePath> -c sandbox_workspace_write.writable_roots=[] -c sandbox_workspace_write.exclude_tmpdir_env_var=true -c sandbox_workspace_write.exclude_slash_tmp=true`: Windows `codex-cli 0.174.0` confinement was empirically probed as above, while macOS/Linux and newer Codex releases rely on Codex CLI's native OS sandbox and have not yet been independently probed by Parley. Future provider adapters without verified OS-level write confinement (including shared `.git` protection) must keep `worktreeEdit` and `worktreeResume` disabled rather than relying on prompt instructions as a fallback.

### Stateless Concurrency & Restart Boundary

Within a single Parley MCP server process, token-owned in-memory reservations enforce two distinct scopes:
- **Session exclusion (all tools):** prevents overlapping turns on the same canonical `provider:sessionId` across `parley_ask`, `parley_review`, `parley_resume`, and `parley_edit_worktree`.
- **Worktree-path exclusion (edit vs. edit only):** prevents overlapping `parley_edit_worktree` turns on the same canonical `worktreePath` (read-only tools running under a *different* session do not lock `cwd` and may observe concurrent edits).

Reservations stay held past `cancel()`'s 2-second grace window (`terminationPending: true`) and post-spawn child errors until the child process actually closes, and unsettled jobs are excluded from retention pruning. Any reservation object is permanently closed on release so late stream events cannot leak locks. Emitted-identity caps (32 keys per turn) and malformed authoritative identity events escalate to a provider-wide unresolved lock until settlement. Stateless validation of `{ cwd, sessionId, worktreePath }` continues working cleanly across server restarts; however, hard kills (`SIGKILL`) and separate MCP server instances do not share in-memory reservations.

Note that `continuity.enforcedReadOnly` in `parley_providers` reflects validated adapter declarations under stock execution assumptions; configuring a custom executable via provider `command` does not independently prove that external binary honors the adapter's sandbox flags.

### Multi-Provider Read-Only Contract (Supported & Planned Providers)

Not all external CLIs enforce read-only identically: Codex CLI enforces an OS-level sandbox (`os-sandbox`), whereas CLIs such as Claude Code rely on application-level tool and permission restrictions (`tool-restriction`). Every adapter must report its enforcement mechanism transparently, disable `ask`/`review` if project settings, hooks, or permissions could bypass read-only, and verify enforcement via disposable-repository smoke tests.

### Who Vouches for a Read-Only Guarantee

Two different mechanisms can make a council or consultation seat read-only, and they must not be conflated:

- **External CLI seats:** Parley enforces read-only in code (hardcoded sandbox flags, protected config keys, strict schemas), verified by tests.
- **Host-native seats:** a Markdown skill cannot make an arbitrary host session read-only. A skill may only bind to a host mechanism that is documented or verified to enforce read-only access with a fresh context, and must decline the route otherwise. Host primitives that share a writable message board or create full write-capable conversations (for example Antigravity's `swarm` and `ConversationService/CreateConversation`) are not eligible blind seats.

Vendor identity follows the same rule: Parley's `defaultVendor` and per-job `attribution` record route expectations and explicit model requests from known inputs—not proof of the upstream model served—and an opaque host alias or a model's self-report never establishes a vendor.

## 3. Config Trust Boundary

Routing preferences (`preferredRuntime`), `worktreeRoot`, and `maxDelegationDepth` decide where prompts and repository contents are sent, so the repository under inspection must not be able to influence them. Parley is designed so that it does not discover config from the inspected workspace:

- Config is loaded only from the explicit `PARLEY_CONFIG` environment variable, or from the durable user config (`~/.parley/config.json`) falling back to `<installRoot>/local/config.json` only when `~/.parley/config.json` does not exist (`ENOENT`). Malformed or unreadable home config fails visibly. Parley never discovers config through the working directory or a tool call's `cwd`.
- A relative `PARLEY_CONFIG` resolves against the installation root rather than the process working directory (hosts may start Parley inside the target workspace), Windows drive-relative forms such as `C:config.json` are rejected, and a non-empty `PARLEY_CONFIG` pointing to a missing file fails visibly.
- **Resolution is not containment.** Parley does not verify that the resolved file lies inside the installation or outside the inspected workspace. An absolute `PARLEY_CONFIG` can point anywhere, so whoever configures the host is responsible for pointing it at a trusted file.
- An empty `PARLEY_CONFIG` (`""`) loads no file.
- `PARLEY_EXTRA_PATH` (optional fallback bin directories recorded by `parley setup` in `mcp_config.json`) is filtered to durable absolute directories (excluding `node_modules/.bin`, `_npx` caches, and repo-local bins) and appended strictly *after* inherited `PATH` so it cannot shadow system binaries.
- Managed worktree placement (`src/utils/worktree.mjs`) protects both the running installation root and the entire `~/.parley/releases` directory (including through symlinks/junctions) so worktrees cannot be placed inside active or inactive staged releases.

## 4. Command Injection, Memory Bounds & Shell Avoidance

- **No shell execution:** Child processes always spawn with `shell: false`.
- **Prompt isolation:** All prompts and custom review instructions are piped via UTF-8 `stdin` (`-`), never passed through shell argument strings or `cmd.exe`.
- **Bounded output capture:** Streaming providers use single-pass incremental JSONL parsing (`collectOutput: false`) with bounded ring buffers; non-streaming providers enforce a byte cap (`maxOutputBytes`, `4 MiB` default) and fail explicitly on overflow rather than parsing truncated output.
- **Windows `.cmd` unwrapping:** Instead of falling back to `cmd.exe /c` on Windows `.cmd` shims, `src/utils/exec.mjs` searches `PATHEXT` first (avoiding extensionless npm POSIX shims) and unwraps forwarding and npm shims directly to the target `.exe` or `node.exe + script.js` with cycle/depth limits. Unrecognized shims fail closed with an actionable configuration message.

## 5. Recursion Guard (`PARLEY_DEPTH`)

Parley enforces flat, hub-and-spoke delegation globally (covering both `/parley` and `/council`) using an environment depth counter (`PARLEY_DEPTH`) checked against `maxDelegationDepth` (default `1` in `src/utils/config.mjs`):

- **Default ceiling (`maxDelegationDepth = 1`):** A top-level host (`PARLEY_DEPTH` unset → `0`) may spawn external provider jobs (which receive `PARLEY_DEPTH=1` in a cloned child environment via `JobManager.startJob()`). Any nested Parley server running at `PARLEY_DEPTH >= maxDelegationDepth` denies all four provider-spawning tools (`parley_ask`, `parley_resume`, `parley_review`, `parley_edit_worktree`) before directory/Git checks or process creation. Setting `maxDelegationDepth: 0` disables even top-level delegation.
- **Fail-closed parsing:** Only an absent (`undefined`) `PARLEY_DEPTH` defaults to `0`. Empty, negative, fractional, non-numeric, or out-of-range values fail closed and block spawning with a diagnostic error.
- **Diagnostics stay callable:** `tools/list`, `parley_providers` (which reports `delegationDepth`, `maxDelegationDepth`, `delegationAllowed`, and any `delegationBlockedReason`), `parley_job_status`, and `parley_job_cancel` remain callable at any depth so health checks (`scripts/doctor.mjs`) continue to work.
- **`delegationAllowed: false` stops all delegation, not just external CLIs:** host skills must treat it as an unconditional hard stop for both `parley` and `council`. A recursion or policy block must never be answered by launching host-native seats instead, and an *unavailable* CLI (a missing candidate route) is a different condition from a *denied* delegation (a policy stop).
- **Vendor MCP env allowlists (required host config):** This guard protects against accidental recursion across properly configured Parley paths. External CLIs that filter stdio MCP environments must explicitly forward `PARLEY_DEPTH` (and `PARLEY_CONFIG` when custom policy files are used):
  - **Codex CLI (planned host integration):** Codex builds stdio MCP environments from an allowlist that omits `PARLEY_DEPTH` by default; register Parley in Codex with `env_vars = ["PARLEY_DEPTH", "PARLEY_CONFIG"]` and never pin a literal `env.PARLEY_DEPTH = "0"`.
  - **Claude Code (planned provider/host integration):** Inherits env by default, but when `CLAUDE_CODE_MCP_ALLOWLIST_ENV=1` is active, forward it in `.mcp.json` via `"env": { "PARLEY_DEPTH": "${PARLEY_DEPTH:-0}" }`.
  - Host subagents sharing the Chair's MCP server connection inherit the Chair's depth, and vendor-internal read-only helpers remain under vendor control.

## 6. Repository Hygiene Boundary

- Generated machine-local files (`hosts/**/mcp_config.json`) and local overrides (`local/`, `logs/`, `transcripts/`, `.env*`) stay gitignored.
- Tracked files, docs, and test fixtures contain zero secrets or hardcoded machine-specific paths and use synthetic prompts and generic paths.

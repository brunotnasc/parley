# Parley Engineering & Hygiene Conventions

## Core Architecture Rules

1. **Zero Runtime Dependencies:** Keep the MCP server, job manager, and provider adapters pure Node.js 24+ native ESM (`.mjs`) using built-in modules and `node:test`. Do not add npm runtime dependencies without an explicit architectural decision.
2. **Thin Provider Wrappers:** Delegate authentication, model catalogs, sandboxing, and session storage to each native vendor CLI. Never read, store, or prompt for provider API keys.
3. **Host-Driven Orchestration:** Keep `src/mcp/` focused on reliable transport, job lifecycle, and safety guardrails. Multi-agent deliberation workflows (like the Agent Council) belong in host `SKILL.md` files and `src/council/rubrics/`.
4. **Protocol Stdio Purity:** The stdio MCP server (`src/mcp/server.mjs`) owns `stdout` exclusively for JSON-RPC frames. Write all diagnostics or debug logs to `stderr` only.

## Safety Guardrails (Enforced in Code)

- `parley_ask`, `parley_resume`, and `parley_review` **must** hardcode read-only execution modes (e.g., Codex `-s read-only`). Callers cannot elevate sandbox privileges or run a resumed thread in `workspace-write` mode through these tools.
- `parley_edit_worktree` **must** verify that `cwd` is inside a Git repository, provision or revalidate a Parley-managed detached linked worktree under `worktreeRoot` (auditing untrusted repository Git config for executable hooks/filters before checkout), and enforce write confinement (e.g., Codex `-s workspace-write -C <worktreePath>` with `sandbox_workspace_write.writable_roots=[]`, `exclude_tmpdir_env_var=true`, and `exclude_slash_tmp=true`) so the user's active working tree is never mutated in place.

## Cross-Platform & Windows Process Safety

- **Never pass prompts through a shell or CLI argv:** Always pipe prompt text via `stdin` (e.g., `codex exec ... -`). Multi-line text, quotes, backticks, and `$variables` corrupt under Windows `cmd.exe` / PowerShell parsing.
- **Windows `.cmd` shim safety:** On Node.js v24+, `child_process.spawn` with `shell: false` throws `EINVAL` when targeting `.cmd`/`.bat` shims. Resolve underlying native executables or JS entrypoints via `src/utils/exec.mjs` and never invoke a shell with untrusted arguments.

## Repository Hygiene

- **Zero secrets:** Never commit API keys, tokens, cookies, or credentials in tracked files.
- **Generated machine configs stay untracked:** Commit only `*.example.json`. Generated `hosts/**/mcp_config.json` and local overrides (`local/`, `logs/`, `transcripts/`, `.env*`) must remain gitignored.
- **Sanitized fixtures only:** All recorded CLI output in `tests/fixtures/` must use synthetic prompts and generic paths (e.g., `/workspace/example`).

## Testing Expectations

- Run `npm test` after every code change.
- Run `npm run doctor` to validate local runtime and CLI health.
- Add unit tests with sanitized fixtures whenever changing CLI argument construction, stream parsing, job transitions, or MCP tool handlers.

## Git Conventions

- **Default branch:** `master`.
- **Commit messages:** Write plain imperative statements without prefixes (do **not** use Conventional Commit tags like `feat:`, `fix:`, `chore:`, or `docs:`). Start with a capitalized imperative verb, keep the subject concise, and omit a trailing period (e.g., `Add Claude Code provider adapter`).
- **Changelog:** Before opening a PR with user-visible changes, update `## [Unreleased]` in `CHANGELOG.md` with concise Keep a Changelog entries (`Added`, `Changed`, `Fixed`, etc.).

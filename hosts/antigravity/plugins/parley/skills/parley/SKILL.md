---
name: parley
description: >-
  Get cross-vendor second opinions and targeted follow-ups through eligible host-native
  or external CLI routes. Use when the user asks to consult another agent such as Codex,
  continue a Parley thread, run a provider-native code review, or explicitly delegate
  implementation in an isolated Git worktree.
---

# Parley — Direct Agent Consultation

Use this skill for direct, lightweight, or single-vendor consultations. Use `/council` for a formal blind panel with at least two distinct vendors.

## Routing Precedence

Apply the same order as `/council` and `docs/council-protocol.md`.

1. **Gate 0a — Delegation policy.** Before dispatching any route, require a successful `parley_providers` result with `delegationAllowed: true` (re-run `parley_providers` after the user signs in to a previously unauthenticated CLI so cached negative results do not persist). If it returns `false`, surface `delegationBlockedReason` and stop. If the call fails or policy is unverified, stop, surface the error, and suggest `parley doctor` (or `npx @brunotnasc/parley doctor`). Both stops apply to host-native routes. A successful check reporting an unavailable CLI — or an `"unauthenticated"` CLI on a stock call with no custom `profile` or custom CLI auth — removes only that CLI's route (surface its `authHint`, such as `codex login`, when needed); treat `authStatus` as advisory when `"unknown"`, when a per-call `profile` is set, or when the user indicates custom native CLI authentication.
2. **Safety, operation support, and thread ownership.** Select routes that enforce read-only access for consultation, review, and follow-ups. Provider-native `parley_review` and isolated `parley_edit_worktree` always run on a supporting external CLI. An existing `sessionId` stays with its owning external CLI — if that owning CLI reports `authStatus: "unauthenticated"` on a stock route with no custom `profile` or custom CLI auth, stop and surface its `authHint` rather than silently handing the follow-up to another runtime (if a custom `profile` or custom CLI auth applies, proceed on the owning CLI). Preserve those boundaries when a requested route is ineligible.
3. **Explicit user intent.** Apply explicit runtime, vendor, model, and natural-language constraints among eligible routes. For example, honor “use Codex CLI” and “use separate runtimes” as runtime constraints. If an explicit constraint cannot be met, stop and explain why. Ask for clarification only when an explicit constraint cannot be met.
4. **Trusted preference and default.** Read `preferredRuntime` from `parley_providers`. Prefer that runtime among otherwise equivalent eligible routes for the same vendor. The default is `"host-native"`, so choose host-native first unless the preference is `"external"`. Never read routing preferences from the inspected workspace. Parley never discovers config through `cwd`. It loads config from `PARLEY_CONFIG`, `~/.parley/config.json`, or `<installRoot>/local/config.json` as a dev fallback. Path resolution does not enforce containment, so the host must point `PARLEY_CONFIG` at a trusted file outside the inspected workspace.

For a cross-vendor consultation, use route evidence to establish that the intended vendor differs from the active session's vendor. An external provider's `defaultVendor` (and per-job `attribution.expectedVendor`) is a stock-route expectation that clears to `null` when Parley knows about a custom provider `command`, `profile`, or provider/endpoint override. Parley does not parse private CLI config files; if the vendor is cleared or unverified, disclose that limitation.

## Antigravity Host-Native Boundary

- `invoke_subagent` with `TypeName: "research"` does not support arbitrary cross-vendor model IDs—it exposes generic tier aliases (`inherit`, `flash_lite`, `flash`, `pro`) and any host-specific internal model choices. An opaque alias establishes a vendor only with a verified host guarantee.
- Use a fresh `research` subagent with `Model: "inherit"` only when trusted host context or a host contract verifies the active session's vendor and the mechanism enforces fresh-context, read-only access. Inheriting the model serves that vendor. Cross-vendor second opinions on Antigravity currently use available external CLIs until the host offers verified cross-vendor model selection in read-only subagents.
- Exclude `swarm` because it shares a writable board. Exclude `ConversationService/CreateConversation` because it creates a write-capable top-level conversation without a clean subagent reply and resume contract.

## Tool Selection Guide

| Goal | Tool | Safety Mode |
| :--- | :--- | :--- |
| Check delegation policy, routing preferences, provider availability and capabilities | `parley_providers` | Discovery |
| Ask a question, request analysis, get a second opinion | `invoke_subagent` (host-native) or `parley_ask` (external) | Verified host restriction or hardcoded read-only |
| Follow up on an earlier external thread (`sessionId`) | `parley_resume` | Hardcoded read-only |
| Run provider-native code review on Git changes | `parley_review` | External, hardcoded read-only |
| Delegate or continue code edits (ONLY when user explicitly asks) | `parley_edit_worktree` | Parley-managed detached Git worktree (`workspace-write`) |
| Check or wait on one `jobId` or batch `jobIds` | `parley_job_status` | Job inspection |
| Stop an active background job | `parley_job_cancel` | Job control |

## Standard Workflow

1. **Announce intent and route before dispatch.** After eligibility checks pass (`parley_providers` and safety/routing gates), send one short, user-visible sentence in the same turn immediately before invoking the tool, and proceed without waiting for confirmation:

   > `I'll ask **<Agent>** (<qualifiers>) to <action>.`

   - **Vendor qualifiers:** use `(OpenAI, expected)` for stock external **Codex CLI** (add `external` if a future provider's name does not end in `CLI`), `(vendor unverified)` when `defaultVendor` is `null` or redirected, and `(<Vendor>, host-native)` for a verified host-native **Antigravity** seat.
   - **External model, effort, and profile:** for each of `model`, `reasoningEffort`, and `profile`, append the explicit per-call value untagged. Otherwise use the corresponding non-null `configuredDefaults` value from `parley_providers` tagged `(configured)`, or omit the field if neither value is set. Render effort as `<value> effort` and profile as `profile <value>`. `configuredDefaults` reflects Parley's general (`ask`) defaults. Private CLI config stays unparsed, and operation-specific overrides such as `review_model` are outside this pre-dispatch view.
   - **Examples:**
     - *Ask:* I'll ask **Codex CLI** (OpenAI, expected; gpt-5.4 (configured), high effort) to assess the caching strategy.
     - *Follow-up (`parley_resume`):* I'll ask **Codex CLI** (OpenAI, expected) to clarify its earlier retry recommendation.
     - *Review (`parley_review`):* I'll ask **Codex CLI** (OpenAI, expected) to review the uncommitted changes. *(Only mention committing when committing is already authorized.)*
     - *Delegated edit (`parley_edit_worktree`):* I'll ask **Codex CLI** (vendor unverified; profile team (configured)) to implement the fix in an isolated worktree.
     - *Host-native:* I'll ask **Antigravity** (Google, host-native) to independently evaluate the design.
   - **Scope:** emit once per substantive ask, follow-up, review, or delegated edit. Never narrate `parley_providers` discovery, `parley_job_status` polling loops, or routine job management.
2. **Pass a focused prompt.** Give the seat the exact question, relevant workspace paths, and key constraints. Supply `cwd` on external calls. Parley pipes prompts through `stdin`. Omit `model`, `reasoningEffort`, and `profile` unless the user asks for overrides so Parley can use the configured defaults.
3. **Handle external job responses.**
   - By default, Parley waits for a `45s` response window before returning compact JSON `{ status: "running", jobId, provider, mode, elapsedMs, lastEvent }` without killing the background process.
   - Completed jobs return `<1-line JSON metadata header>\n\n<raw Markdown response>`. Use `diagnostics: true` for verbose job telemetry. Running snapshots add `route`, `timings`, `recentEvents`, and `stderrTail`. Completed snapshots add `timings`, `stats`, and `stderrTail`. Failed snapshots add `route`, `errorEvidence`, and `stderrTail`. Cancelled snapshots add `route` and `timings`.
   - **Never re-run the original call** if a tool returns `status: "running"`. Instead, poll `parley_job_status({ jobId })` (defaults to `30s` wait; pass `waitMs: 0` for an immediate non-blocking check) until `status` is `"completed"`, `"failed"`, or `"cancelled"`.
   - For launching multiple **different** external providers simultaneously, pass `async: true` on each call, then collect them in one call with `parley_job_status({ jobIds })`.
   - Reserve parallel `async: true` fan-out for distinct providers; on Windows Codex SQLite contention (`database is locked`), see `README.md#known-limitations--troubleshooting`.
4. **Retain the concrete route for follow-ups.** Record the resolved `provider`, returned `sessionId` when available, and any `model`, `reasoningEffort`, and `profile` values explicitly passed on the initial call or reported in the completed `route`. Use `configuredDefaults` only for the pre-dispatch announcement. A returned `sessionId` alone does not establish resumability:
   - While `status === "running"`, any `sessionId` on a fresh creation call is provisional — wait for a completed result before treating it as reusable. Failed and cancelled calls do not yield a verified created session.
   - Resume a completed session via `parley_resume` only when `continuity.resumable` is `true` (or when `continuity` is omitted on a provider without authoritative continuity declarations). For non-resumable operations (for example `parley_review`, which can return a confirmed `sessionId` with `continuity.resumable: false`), start a new call with the relevant prior context instead of calling `parley_resume`.
   - On `parley_resume`, pass that same `provider` and `sessionId`, the targeted `prompt` and `cwd`, and replay the recorded invocation values. For OpenAI Codex CLI, pass a canonical UUID (or a strict lowercase `codex://threads/<uuid>` URI on read-only `parley_resume` only); bare Codex thread names are rejected. Omitting prior overrides can send the CLI back to its default model or profile and cause it to miss the thread.
   - For `parley_edit_worktree`, pass the bare canonical UUID (native URIs are rejected on writable calls), and also retain `worktreePath` and the original creation `baseCommit` per `worktreePath` in durable task state (Form 2 resumptions return `headCommit` and do not replace `baseCommit`; only update `baseCommit` when Form 1 or Form 3 creates a new `worktreePath`). Retain a host-native `conversationId` for follow-ups if the host supports continuing that read-only subagent.
5. **Attribute the completed answer concisely.** Keep normal attribution short, for example *"Via Codex CLI."* Mention requested model or effort from `attribution.requestedModel` or `route` only when the user asked for it or it helps explain the result. If a cross-vendor request ran on a redirected or unverified route (`attribution.expectedVendor` is `null` or missing), disclose that briefly. Never treat `configuredDefaults`, `route`, `attribution.requestedModel`, a vendor expectation, or a model's self-report as confirmation of the upstream model.

## Code Review Rules (`parley_review`)

- `parley_review` requires `cwd` to be inside a Git repository.
- Native git scopes (`scope: "uncommitted"`, `"base"` + `target`, `"commit"` + `target`) **cannot be combined with `instructions`** in Codex CLI.
- When you want custom review instructions (e.g., focus on concurrency or security), set `scope: "custom"` and include both the target scope and review criteria inside `instructions`.

## Delegated Editing Guardrail (`parley_edit_worktree`)

- **Never** call `parley_edit_worktree` proactively during exploration, review, or consultation.
- Call `parley_edit_worktree` **only** when the user explicitly requests delegated implementation or follow-up edits by an external agent.
- `parley_edit_worktree` always takes `cwd` as the source Git repository and supports three explicit forms:
  1. **Create new worktree:** `{ cwd, prompt }` — allocates a detached linked worktree at `cwd`'s committed `HEAD` (uncommitted edits in `cwd` are **not** copied) and returns `worktreePath`, `baseCommit`, and `sessionId`.
  2. **Iterate in existing worktree:** `{ cwd, sessionId, worktreePath, prompt }` (plus original overrides) — resumes `sessionId` inside the validated existing `worktreePath` and returns `headCommit` (preserve the original `baseCommit` per `worktreePath`).
  3. **Continue in a fresh worktree:** `{ cwd, sessionId, freshWorktree: true, prompt }` (plus original overrides) — creates a new detached worktree at `cwd`'s current `HEAD` while keeping `sessionId` context (ideal after integrating/discarding an earlier worktree, or explicitly promoting a read-only `parley_ask` thread into an isolated edit). Include a short factual note in `prompt` stating that the agent is in a fresh checkout at `HEAD` and prior uncommitted edits were not copied; do **not** add speculative deletion warnings on Turn 1.
- **Pre-integration review (required):** Always inspect the actual resulting worktree changes before integrating them — check `git -C <worktreePath> status --short`, review changed content with `git -C <worktreePath> diff` plus any newly created untracked files, and inspect the full detached commit range with `git -C <worktreePath> log --oneline <baseCommit>..HEAD` (or `git -C <worktreePath> log --stat <baseCommit>..HEAD`).
- **Read-only inspection of worktree edits:** To ask read-only follow-up questions about changes in a worktree, call `parley_resume` with `cwd: worktreePath` (not the main repo `cwd`), `sessionId`, and original overrides.
- **Git metadata guardrail:** Keep delegated edit prompts scoped to concrete deliverables and verification steps; instruct the agent not to modify shared repository branches/refs, remotes, hooks, or Git config, and to leave edits uncommitted unless commits were explicitly requested (note: on Windows Codex CLI, `.git` and worktree admin dirs are read-only inside the sandbox, so edits stay uncommitted for host review).
- **Cleanup after integration or discard:** Never remove a worktree while `terminationPending: true`, and never auto-discard a worktree if its original `baseCommit` is unknown without explicit user confirmation. Before removing a detached worktree, confirm both uncommitted/untracked files (`git -C <worktreePath> status --short`) and the full detached commit range (`git -C <worktreePath> log --oneline <baseCommit>..HEAD`) have been integrated, preserved on a branch/tag, or explicitly discarded, then run `git worktree remove <worktreePath>` (or `--force` when explicitly discarding).

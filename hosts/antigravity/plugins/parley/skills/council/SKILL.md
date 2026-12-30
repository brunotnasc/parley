---
name: council
description: >-
  Convene a blind Agent Council with at least two distinct model vendors across eligible
  host-native and external CLI routes. Use when the user asks for an Agent Council,
  multi-agent deliberation, or a second-opinion panel on architecture, debugging, or code
  review. The Chair runs a fresh-context pass, optional symmetric cross-examination,
  and an attributed synthesis.
---

# Agent Council Protocol (Antigravity Host Binding)

Apply `docs/council-protocol.md` inside Antigravity. The live conversation serves as **Chair**. It frames the question, dispatches seats, moderates cross-examination, and synthesizes the answers. The Chair never holds a seat or counts toward quorum.

## Step 0 — Verify Policy, Then Check the Final Roster

### Gate 0a — Unconditional Policy Stop

Call `parley_providers` if it has not been checked in this session, whenever policy state is unverified, or after the user signs in to a previously unauthenticated CLI so cached negative results do not keep blocking them. Proceed to Gate 0b only with a **successful** result reporting `delegationAllowed: true`.

- If `delegationAllowed: false`, surface `delegationBlockedReason` and stop immediately.
- If the policy check fails or yields no verified decision, surface the error, suggest `parley doctor` (or `npx @brunotnasc/parley doctor`), and stop immediately. Server and config failures leave policy unverified. A successful check can report that no CLIs are installed.

Either stop means **zero seats**, including host-native `research`. Never use a host-native route to bypass the recursion or delegation guard.

### Gate 0b — Two-Vendor Quorum on the Final Constrained Roster

Build candidates from routes that meet all six requirements of the **Qualifying Seat Standard**.

1. **Fresh context.** Start with no inherited conversation history, Chair task memory, or peer replies.
2. **Identical frozen envelope.** Each seat gets the exact same neutral question, constraints, workspace paths, and rubric.
3. **Enforced read-only access.** External seats use the hardcoded Parley read-only mode. Host-native seats require verified host enforcement.
4. **No peer peeking.** Keep Round 1 answers and run records in private host state outside the shared workspace.
5. **No recursive delegation.** Tell seats to answer independently without invoking Parley or consulting other seats. Use non-delegating host subagents. The server enforces its configured `PARLEY_DEPTH` ceiling for Parley MCP calls.
6. **Identifiable vendor.** Use trusted route evidence. Model self-report cannot establish a vendor.

**Antigravity host-native evidence.** Allow at most one host-native seat, strictly a fresh `invoke_subagent` with `TypeName: "research"` and `Model: "inherit"`. Require trusted host context or a documented or verified host contract that establishes the active session's model vendor (for example, Google or Anthropic) and verifies the seat's fresh-context, read-only isolation. The inherited vendor must be distinct from every selected external seat vendor. Exclude opaque tier aliases `flash_lite`, `flash`, and `pro` from vendor slots. Exclude `swarm` because it shares a writable board and `ConversationService/CreateConversation` because it creates a write-capable top-level conversation without a clean subagent reply and resume contract.

**External CLI evidence.** Use an available provider with `ask` capability whose `authStatus` is not `"unauthenticated"` on the stock login route. An unavailable CLI, or an `"unauthenticated"` CLI on a stock call with no custom `profile` or user-configured non-stock provider, removes only its own route (surface its `authHint`, such as `codex login`, when it causes the roster to fall short). When a planned call uses a custom `profile` or the user indicates custom native CLI authentication (or `authStatus` is `"unknown"`), treat `authStatus` as advisory with a brief disclosure or warning. Use `defaultVendor` from `parley_providers` as the configured stock-route expectation (Parley clears it to `null` when Parley config sets a custom provider `command`, `profile`, or redirecting provider/endpoint override), and disqualify the route if `defaultVendor` is `null` or the planned call adds a redirecting `profile` or provider override. Run this check without opening Parley's config files. Parley does not inspect redirects inside private CLI config files. A future host with two verified read-only host-native vendors could reach quorum without external CLIs. Antigravity currently has at most one such vendor.

Apply the same precedence as `/parley` before checking quorum.

1. **Delegation policy.** Gate 0a must pass.
2. **Safety, operation support, and thread ownership.** Use only qualifying routes. Provider-native `parley_review`, isolated `parley_edit_worktree`, and follow-ups on an existing external `sessionId` stay on the supporting or owning external CLI. The blind pass always starts fresh and read-only.
3. **Explicit user intent.** Apply runtime, vendor, model, and natural-language constraints among eligible routes, including “host-native only,” “use Codex CLI,” or “use separate runtimes.” Preserve every explicit constraint. If no eligible roster satisfies it, stop and explain why.
4. **Trusted preference and default.** Read `preferredRuntime` from `parley_providers` and prefer it among otherwise equivalent eligible routes for the same vendor. The default is `"host-native"`, so choose host-native first unless the preference is `"external"`. Never read routing preferences from the inspected workspace. Parley never discovers config through `cwd`. It loads config from `PARLEY_CONFIG`, `~/.parley/config.json`, or `<installRoot>/local/config.json` as a dev fallback. Path resolution does not enforce containment, so the host must point `PARLEY_CONFIG` at a trusted file outside the inspected workspace.

Select one seat per vendor. Default to two seats and add a third automatically only if it brings a relevant perspective. Larger rosters require an explicit user request. If the **final constrained roster** has fewer than two distinct, identifiable vendors, launch zero seats. Name the missing, unverifiable, colliding, or constraint-blocked route and suggest `parley doctor` (or `npx @brunotnasc/parley doctor`) where relevant. Offer a single-vendor `/parley` consultation. Repeated same-vendor sessions and `prior-chair-context` inline mode do not qualify as formal councils. Route lightweight, inline, or single-vendor checks to `/parley`.

## Round 1 — Fresh-Context Parallel Pass

Choose the rubric lens that best fits the question.

- **architecture** — design boundaries, trade-offs, scalability, reversibility
- **debugging** — root-cause hypotheses, falsifying checks, minimal safe fix
- **review** — correctness, invariants, edge cases, prioritized findings (`P0`–`P3`)
- **default** — general technical or strategic trade-off decision

Freeze one neutral envelope containing the objective problem and question, user constraints, relevant workspace paths, independent read-only work instructions, and the selected rubric. Distinguish verified facts from assumptions and omit prior stances.

```text
You are participating in a blind Agent Council deliberation (lens: <default|architecture|debugging|review>).
Focus on <criteria for the selected lens>.
Answer independently without invoking Parley or consulting other seats.
Keep workspace access read-only.
Inspect relevant files in the workspace if needed, and stay concise (200–400 words).

Context & Question:
<objective problem statement, constraints, facts vs. assumptions, and key file paths>

Respond using exactly these 5 headings:
1. Position
2. Key Trade-offs
3. Risks & Blind Spots
4. Concrete Recommendation
5. Confidence (High / Medium / Low + one-sentence reason)
```

After Step 0 gates pass and immediately before dispatching Round 1, send one short, user-visible sentence stating the council's purpose and rubric lens, followed by a compact planned-roster table, and proceed in the same turn without waiting for confirmation (never narrate `parley_providers` discovery or `parley_job_status` polling):

> I'll convene an Agent Council to \<purpose\> using the **\<lens\>** lens.

| Seat | Agent | Vendor | Model / Effort |
| :--- | :--- | :--- | :--- |
| Seat 1 | Antigravity (host-native) | Google | inherited |
| Seat 2 | Codex CLI (external) | OpenAI (expected) | gpt-5.4 (configured) · high |

- **Model / Effort honesty:** on a host-native seat, show `inherited (<human-readable model>, <effort>)` only when trusted host context exposes them, otherwise `inherited` (never guess or emit raw internal model slugs). On an external seat, show each explicit `model` or `reasoningEffort` override untagged. For an omitted field, show its non-null `configuredDefaults` value from `parley_providers` tagged `(configured)`. Show `default` for an unknown model and omit unknown effort. Examples include `gpt-5.4 (configured) · high`, `default · medium (configured)`, and `gpt-5.4 (configured) · medium (configured)`. Private CLI config may supply defaults that Parley does not parse.
- **Vendor qualifier:** keep `(expected)` on stock external seats so unconfirmed upstream routing is never overstated.

Dispatch all selected seats in parallel with the exact same frozen envelope.

- **Host-native, if selected.** Call `invoke_subagent` with `TypeName: "research"`, `Model: "inherit"`, `Role: "Council Member (Antigravity)"`, and `Prompt` set to the frozen envelope. Retain its `conversationId`.
- **External.** Call `parley_ask` for each seat with its explicit `provider`, workspace `cwd`, the frozen envelope as `prompt`, and `async: true`. Collect results via `parley_job_status({ jobId })` or batch `parley_job_status({ jobIds })`. Retain completed answers and keep polling only still-running jobs until all settle. Record each seat's `provider`, returned `sessionId`, and any explicit `model`, `reasoningEffort`, and `profile` used on its initial call.

Keep the envelope, concrete routes, attribution, answers, and run records in private conversation state or private host storage outside the shared workspace. Keep peer stances private throughout Round 1.

## Round 2 — Symmetric Targeted Cross-Examination (Optional, Max 1 Round)

Run Round 2 only when seats materially disagree or surface different risks that could change the decision. Check that Gate 0a still holds and that every affected seat can resume its own read-only thread.

Give **every affected seat equal standing**. Before resuming seats, send one short, user-visible sentence naming the affected seats and the specific disagreement or risk — do not repeat the roster table or qualifiers — and proceed in the same turn without waiting for confirmation:

> I'll ask **Seat 1 (Antigravity)** and **Seat 2 (Codex CLI)** to reassess \<specific disagreement or risk\>.

Resume affected seats in parallel with a concise summary of the opposing claim or blind spot. Ask whether it changes the recommendation and what evidence would settle any remaining disagreement.

- **Host-native.** Call `send_message` with the existing read-only `research` subagent's `conversationId`.
- **External.** Call `parley_resume` with the same `provider` and `sessionId`, the workspace `cwd`, and any explicit `model`, `reasoningEffort`, and `profile` from Round 1. Replaying the concrete route keeps the seat on the same backend and model. For multiple external resumptions, use `async: true` and batch status polling.

If any affected seat cannot resume, disclose the limitation and skip the one-sided rebuttal. Cap cross-examination at one round.

## Round 3 — Chair Synthesis & Post-Dispatch Recount

Recount distinct eligible vendors from completed Round 1 answers.

- **External.** Reconcile with the completed job's `attribution.expectedVendor`. The server computes `expectedVendor` from the effective invocation and Parley config settings, clearing it to `null` when a custom provider `command`, `profile`, or redirecting provider/endpoint override applies. Recheck distinctness and explicit constraints if the evidence differs from the plan. Exclude unknown or `null` vendors from quorum and count a duplicate vendor only once. Disclose attribution conflicts.
- **Host-native.** Carry forward the trusted pre-dispatch vendor evidence. Never promote expected or inherited identity to confirmed proof of the upstream model, and never treat a model's self-report as vendor evidence.

If fewer than two distinct eligible vendors completed Round 1, report surviving answers as individual consultations. State which seats or vendors failed or were disqualified and why. Label the synthesis an Agent Council only when the recount reaches quorum.

Present a concise, attributed synthesis.

1. **Council Roster & Lens.** Start with a one-line header (`**Lens:** <lens> · **Round 1:** fresh-context · **Round 2:** <ran | skipped>`), followed by the reconciled roster table reusing the exact Round 1 seat columns plus `Round 2`:

   | Seat | Agent | Vendor | Model / Effort | Round 2 |
   | :--- | :--- | :--- | :--- | :--- |
   | Seat 1 | Antigravity (host-native) | Google | inherited | ran |
   | Seat 2 | Codex CLI (external) | OpenAI (expected) | gpt-5.4 (configured) · high | ran |

   For each completed external job, compare `attribution.requestedModel` (or `route.model`) and `route.reasoningEffort` with the values shown in Round 1. For each returned value that fills a gap or differs from the explicit or `(configured)` value shown, update only that portion to `<value> (requested)`. Preserve the other portion unless it also needs updating. A model-only update can read `<requestedModel> (requested) · high` or `<requestedModel> (requested) · medium (configured)`. Never treat `configuredDefaults`, `route`, or `attribution.requestedModel` as confirmation of the upstream model.

   Add a short disclosure note below the table whenever a seat failed, was disqualified on recount, ran on an unverified/redirected route (`expectedVendor: null`), or had an attribution conflict.
2. **Consensus.** Summarize findings independently shared by eligible seats.
3. **Key Disagreements & Trade-offs.** Attribute material differences and distinct blind spots to their seats.
4. **Recommended Decision & Next Steps.** Give the Chair's recommendation, decisive trade-off, and immediate next step. Disclose any critical constraint omitted from the frozen envelope or rerun the affected question with it visible to every seat. Vendor diversity governs seat selection. Weigh claims on evidence so that one reproducible counterexample outweighs two seats' agreement.

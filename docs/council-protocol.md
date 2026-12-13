# Agent Council Protocol

The **Agent Council** is a host-driven multi-agent deliberation protocol backed by reusable rubrics under `src/council/rubrics/` and bound to each host environment via its host-specific skill (for example, `hosts/antigravity/plugins/parley/skills/council/SKILL.md`).

Its goal is to extract genuinely independent perspectives and blind-spot catches from **different model vendors** without anchoring bias, author/sunk-cost bias, groupthink, or sprawling transcripts. Models from one vendor tend to share training lineage and reasoning habits, so vendor diversity — not just model diversity — is what makes a council worth running.

## Seats: Vendor × Runtime

A council member is a **seat**, described by two independent facts:

- **Vendor:** who developed the model (for example Google, Anthropic, OpenAI).
- **Runtime:** how the seat is executed — **host-native** (a fresh session inside the host application) or **external** (a vendor CLI driven through the Parley MCP server).

The protocol is transport-agnostic: a seat qualifies because of what it guarantees, not because of how it is reached. Parley's MCP server only supplies the **external** runtime; host skills decide which host-native mechanisms (if any) can satisfy the same guarantees.

## Roles & Context Separation

- **Chair (Live Session):** Frames the neutral question, freezes the shared prompt envelope, dispatches seats, moderates optional cross-examination, and writes the final synthesis. **The Chair never holds a member seat and never counts toward the vendor minimum.**
- **Council Members (Seats #1..N):** Independent, read-only sessions that inspect the workspace in a fresh context and submit structured stances under the same rubric.

### Qualifying Seat Standard

Every seat must satisfy all six invariants:

1. **Fresh Context:** Zero inherited conversation history, zero task-specific memory from the Chair's thread, and zero visibility into peer replies during Round 1.
2. **Identical Frozen Envelope:** Every seat receives the exact same neutral problem statement, user-stated constraints (distinguishing facts from assumptions), workspace paths, and rubric — without signaling a preferred answer.
3. **Enforced Read-Only Access:** The seat cannot mutate the workspace. External seats get this from hardcoded Parley flags; host-native seats must use a host mechanism that actually enforces it. **A skill cannot make an arbitrary host session read-only** — it can only select a verified read-only mechanism or decline to use that route.
4. **No Peer Peeking:** Round 1 answers and run records are kept out of the shared workspace so read-only file inspection cannot leak peer stances.
5. **No Recursive Delegation:** Member seats must not invoke Parley recursively or consult other council seats. Parley enforces a global recursion ceiling (`PARLEY_DEPTH` against `maxDelegationDepth`, default `1`) across configured Parley MCP paths, paired with choosing non-delegating host subagents where available. *(Host subagents that share the Chair's MCP connection inherit its depth, vendor MCP env allowlists such as Codex's require forwarding `PARLEY_DEPTH`, and vendor-internal read-only helpers remain under vendor control.)*
6. **Identifiable Vendor:** The seat's model vendor is established by trusted evidence (see [Identity Integrity](#identity-integrity--attribution)). An opaque alias or a model's self-report does not establish a vendor.

## The Two-Vendor Gate

A formal council requires **at least two completed Round 1 answers from distinct, identifiable model vendors.**

- **At most one seat per vendor.** Duplicate same-vendor seats (including the same vendor reached through two runtimes) are not allowed and never count toward the minimum.
- **Default roster:** two seats; the automatic roster is capped at **three** distinct vendors, adding a third only when it brings a relevant perspective. Larger panels require an explicit request.
- **Checked twice:** before dispatch (can the planned roster qualify?) and again at synthesis (did two eligible vendors actually answer?).
- **Vendor diversity is a selection rule, not a quality metric.** Two vendors can still accept the same faulty premise from the envelope. Give more weight to one seat's reproducible counterexample than to two seats' agreement.

### Step 0 Gates

**Gate 0a — Delegation policy (unconditional hard stop).** Dispatch requires a **successful** `parley_providers` result reporting `delegationAllowed: true`. Treat anything else as a stop, and launch nothing — including host-native seats:

- `delegationAllowed: false` (for example `PARLEY_DEPTH` reached `maxDelegationDepth`, `maxDelegationDepth: 0`, or a malformed value failing closed): surface `delegationBlockedReason`.
- A **failed policy check** (the Parley server did not start or `parley_providers` could not be called, for example because `PARLEY_CONFIG` is invalid): there is no policy result, so do not treat it as "zero installed CLIs" and proceed with host-native seats. Surface the error and suggest `node scripts/doctor.mjs`.

A recursion or policy block must never become a reason to route around Parley's guard.

**Gate 0b — Vendor quorum on the final roster.** Build the candidate pool from every route that satisfies the Qualifying Seat Standard, apply routing and any explicit user constraints (see below), and pick one seat per vendor. The **final selected roster** — not the unfiltered pool — must contain at least two distinct identifiable vendors:

- An **unavailable external CLI — or an `authStatus: "unauthenticated"` CLI on a stock route with no custom `profile` or custom native CLI auth — removes only its own candidate route**; it does not stop the council if the remaining routes still reach two vendors. When an unauthenticated route causes quorum to fall short, surface its `authHint` (for example `codex login`). Treat `authStatus` as advisory (remaining eligible with a brief disclosure/warning) when it is `"unknown"`, when a planned call uses a custom `profile`, or when custom native CLI auth applies; hosts should re-run `parley_providers` after the user signs in.
- A host with two verified host-native read-only seats from distinct vendors may convene a formal council with **zero** external providers installed.
- Explicit constraints narrow the pool *before* the check. If a constraint (for example "host-native only") leaves fewer than two vendors, stop rather than launching a partial roster or silently relaxing the constraint, and tell the user which constraint blocked it.
- If fewer than two vendors qualify, fail fast **before launching any seat**: name which route was unverifiable or missing, suggest `node scripts/doctor.mjs` where relevant, and offer a single-vendor `parley` consultation instead.

#### Vendor Evidence

A vendor qualifies only on trusted route evidence, evaluated at both gates:

- **External route, before dispatch:** the adapter's `defaultVendor` from `parley_providers` qualifies **only if** the planned call introduces no redirecting settings (no custom `profile`, and no provider or endpoint overrides in call parameters or Parley config) and Parley config does not set a custom provider `command`. `defaultVendor` is the stock expectation; it does not see redirects inside the user's private CLI config files, which Parley does not parse (a documented blind spot).
- **Host-native route, before dispatch:** a documented or verified host guarantee of the seat's vendor and of its read-only, fresh-context isolation. Opaque aliases do not qualify. Host-native seats have no MCP job `attribution`, so the Chair carries that pre-dispatch host evidence (plus any model identity the host reports) forward as the seat's vendor evidence at synthesis.
- **At synthesis (external seats):** reconcile with each completed job's `attribution`. Use `confirmedVendor` when present (and re-check distinctness if it differs from the plan); otherwise use `expectedVendor`. A seat whose vendor is `null`/unknown — including an `expectedVendor` cleared because a redirect was detected — or that duplicates another seat's vendor does **not** count toward the quorum.

### Routing Rule (shared with `parley`)

Seat routes are chosen with the same precedence in both the council and direct consultations. Intent wins only **among eligible routes**; it never overrides policy, safety, or thread ownership:

1. Delegation policy (Gate 0a).
2. Safety, operation support, and thread ownership (a follow-up on an existing `sessionId` stays on the runtime that owns the thread).
3. Explicit user intent: a runtime ("use Codex CLI", "use separate runtimes"), a vendor, or a model.
4. The trusted `preferredRuntime` setting from Parley's own configuration (`host-native` by default).
5. **Host-native first** among otherwise equivalent eligible routes for the same vendor.

`preferredRuntime` is read through `parley_providers`. Parley never discovers config through the repository under inspection; it comes from the Parley installation or from the file the host names via `PARLEY_CONFIG`, which the host must point at a trusted file (path resolution is not a containment check).

## Deliberation Rounds

### Round 1 — Blind Independent Pass

- Dispatch all seats in parallel where possible using the exact same frozen envelope (rubric selected from `src/council/rubrics/`: `default`, `architecture`, `debugging`, `review`).
- Every seat answers under the same compact template: **Position**, **Key Trade-offs**, **Risks & Blind Spots**, **Concrete Recommendation**, **Confidence**.
- Before dispatch, the Chair states the intended roster in **one line** (vendor + runtime per seat) and proceeds without asking configuration questions, unless an explicit user constraint cannot be met.
- The Chair retains the frozen envelope and every attributed answer in private host state (never inside the shared workspace) before sharing any critiques.

### Round 2 — Symmetric Targeted Cross-Examination (Optional, Max 1 Round)

- Skipped when seats already converge. Triggered only when seats materially disagree or surface non-overlapping risks that could change the decision.
- **Equal standing:** every affected seat receives a concise summary of the opposing claim or blind spot and responds by resuming its own read-only session. If a seat cannot resume, the Chair discloses that and skips a one-sided rebuttal.
- When resuming an external seat, replay the concrete route recorded from its first turn: the same `provider`, plus any `model`, `reasoningEffort`, and `profile` that turn used. Otherwise the CLI may resume on its default provider, profile, or model and fail to find the thread or answer from a different backend.
- Capped at **one round** by default to bound latency and token usage.

### Round 3 — Chair Synthesis

Recount the completed answers, then present a concise, attributed synthesis:

1. **Council Roster & Lens:** Rubric lens, whether Round 2 ran, and for every seat its **Vendor**, **Model** (requested vs. confirmed), **Runtime**, **Round 1 Context**, **Round 2** participation, and **token usage** when available.
2. **Consensus:** Findings and recommendations independently shared across seats.
3. **Key Disagreements & Trade-offs:** Material differences and distinct blind spots, attributed by seat.
4. **Recommended Decision & Next Steps:** Chair decision, decisive trade-off, and immediate next step. If a critical constraint from the main conversation was omitted from the frozen envelope, disclose it transparently (or rerun affected questions with that constraint visible to all seats).

**Shortfall handling:** if failures after dispatch leave fewer than two distinct vendors with completed answers, do **not** call the result a cross-vendor council. Report each surviving answer honestly as an individual consultation and say which seat or vendor was lost.

## Non-Qualifying Patterns

- **Repeated same-vendor seats** (several fresh sessions on one provider) do not qualify as a cross-vendor council.
- **`prior-chair-context` inline mode** (the Chair taking a seat) is outside the formal council protocol. A quick inline or single-vendor second opinion belongs in the `parley` skill, where it is a consultation rather than a council and is labeled as such.

## Identity Integrity & Attribution

Attribution distinguishes what was *requested or expected* from what was *confirmed*:

- **Expected vendor** comes from an adapter's `defaultVendor` and is cleared to `null` when the known invocation inputs could redirect the CLI: a nonblank profile, a model provider other than the exact stock ID, or a recognized provider/endpoint override. This is a conservative check of known settings, not comprehensive redirect detection. Parley does not parse ambient settings inside a user's private CLI config files, so a redirect configured there is a documented blind spot.
- **Requested model** is the explicit model selection Parley passed; **confirmed vendor/model** are filled only from runtime-emitted evidence and are `null` when the CLI reports none. Never promote an expected or inherited identity to *confirmed*, and never treat a model's self-report as evidence.
- **Opaque aliases** (such as a host's `pro`/`flash` tiers) cannot fill a vendor slot without a verified vendor guarantee for that route. A documented vendor guarantee can suffice even when the exact model revision is unavailable.
- **Usage:** report per-seat token usage when the job result includes it. `reportUsage` is a server-side output filter: completed results include compact `usage` when it is known and `reportUsage` is not `false`, and completed results under `diagnostics: true` always include it (`null` when unknown). It has no effect on routing. Never infer cost or remaining quota from token counts.

## Host Binding

Each host skill maps the protocol onto what that host can truly guarantee, advertising only routes its binding can substantiate. See `hosts/antigravity/plugins/parley/skills/council/SKILL.md` for the Antigravity binding. A host that cannot spawn a verified fresh-context read-only native seat simply contributes no host-native candidates and relies on external providers.

Host-wide and external-runtime concerns not covered here (sandbox flags, session storage, authentication) remain with each vendor CLI; see [security.md](security.md).

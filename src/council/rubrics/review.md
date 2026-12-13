# Council Rubric: Code & Diff Review

Review the target code or diff with high signal and low noise. Prioritize correctness, safety invariants, and subtle edge cases over style nitpicks.

## Required Response Format

### 1. Position (Overall Verdict)
Summarize readiness (`Approve`, `Approve with minor notes`, or `Request changes`) in 2–3 sentences.

### 2. Key Trade-offs & Findings
List concrete issues ordered by severity (`[P0]` critical/security, `[P1]` bug/data loss, `[P2]` edge case/contract mismatch, `[P3]` polish), referencing file paths and line numbers where possible.

### 3. Risks & Blind Spots
Highlight untested paths, concurrency/lifecycle edge cases, platform assumptions, or contract drift.

### 4. Concrete Recommendation
State the smallest set of required edits and verification tests before merging.

### 5. Confidence
State `High`, `Medium`, or `Low` and note any areas not inspected.

# Council Rubric: Debugging & Root Cause

Diagnose the failure or unexpected behavior systematically without guessing fixes blindly. Cite observed symptoms, code paths, or logs.

## Required Response Format

### 1. Position (Primary Hypothesis)
State the most likely root cause in 2–4 sentences, plus the top alternative hypothesis if evidence is incomplete.

### 2. Key Trade-offs (Fix Options)
Compare candidate fixes (minimal tactical fix vs. structural fix) and note blast radius or behavioral changes.

### 3. Risks & Blind Spots
Identify missing diagnostics, race conditions, environment-specific factors, or regressions a naive patch could trigger.

### 4. Concrete Recommendation
Specify:
1. The fastest falsifying check/repro to confirm the root cause.
2. The minimal safe fix and regression test to add.

### 5. Confidence
State `High`, `Medium`, or `Low` based on current evidence.

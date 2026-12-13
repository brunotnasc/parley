# Council Rubric: Architecture & Design

Evaluate the proposed architecture or technical choice across boundaries, failure modes, and reversibility. Stay concise and cite specific files or interfaces when relevant.

## Required Response Format

### 1. Position
Recommend the preferred design or boundary in 2–4 sentences.

### 2. Key Trade-offs
Compare the top options along:
- Complexity & maintenance cost
- Extensibility & coupling
- Performance / operational behavior
- Reversibility (one-way vs. two-way door)

### 3. Risks & Blind Spots
Call out scaling bottlenecks, subtle state/lifecycle bugs, security or isolation gaps, or cross-platform hazards.

### 4. Concrete Recommendation
Specify the minimal clean interface or phased implementation step to execute next.

### 5. Confidence
State `High`, `Medium`, or `Low` with the biggest remaining uncertainty.

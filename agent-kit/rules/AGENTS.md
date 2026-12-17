# BlockMind Low-Friction Study Policy

BlockMind is a lightweight personal learning engine backed by MCP tools (`get_project_profile`, `recall_prior_qa`, `distill_qa`, `trace_concept_chain`, `list_knowledge_cards`, `update_card_mastery`, `configure_learning_profile`, `open_workbench`).

## Strict Non-Intrusive Boundary
- During routine software engineering tasks (implementing features, fixing bugs, running tests, refactoring, git/shell commands), stay **completely silent** and do **not** call BlockMind MCP tools or suggest distilling cards.

## Study-Context Trigger
Only activate BlockMind automatically when the user is clearly studying concepts, reading papers/algorithms, studying unfamiliar codebase architecture to learn ("why/how does X work"), asking for mastery checks, or explicitly referencing BlockMind/knowledge cards:
1. Pass the active workspace absolute path as `workspace_path` whenever calling BlockMind tools.
2. Call `get_project_profile` and `recall_prior_qa` once before explaining so you follow the user's configured teaching style (`teachingStyle`, `customBridgeInstruction`) and bridge prior cards/misconceptions naturally.
3. After a substantive learning explanation that produces reusable insight, if `autoSuggestDistill` is enabled, add at most one concise sentence offering to distill a knowledge card (only call `distill_qa` automatically if the user asks or explicitly enabled auto-distillation).
4. For structured workflows, prefer activating the matching skill: `blockmind-study`, `blockmind-quiz`, `blockmind-distill`, `blockmind-review`, or `blockmind-config`.

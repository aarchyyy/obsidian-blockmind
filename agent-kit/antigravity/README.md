# BlockMind Plugin for Antigravity

Lightweight, customizable personal learning engine powered by local SQLite FTS5 + Markdown knowledge cards (`blockmind-card/v1`).

## Included Capabilities
- **MCP Server (`blockmind`)**: Dual-scope storage (`~/.blockmind/` global hub by default, automatic local takeover when `_ai_threads` or `storage: "local"` exists), cross-project bridge recall, concept dependency tracing, and Obsidian Vault interoperability.
- **3-in-1 MCP App Workbench (`BlockMind`)**: Open from the side pane `+` menu, left sidebar, or by calling `open_workbench` — browse cards, toggle mastery, inspect the interactive SVG concept graph, inject cards directly into conversation context, or customize presets & card section templates.
- **5 Progressive Skills**: `blockmind-study`, `blockmind-quiz`, `blockmind-distill`, `blockmind-review`, `blockmind-config`.
- **Low-Friction Rule**: Silent during normal coding/debugging; activates bridge-first recall only in study contexts.

## Quick Customization
- Run `blockmind-config` or open the **BlockMind → 定制配置** tab to switch presets (`general`, `codebase`, `paper`, `defense`, `feynman`), edit custom card sections, or bind an existing Obsidian Vault path.

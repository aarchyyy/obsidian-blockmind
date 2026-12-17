<div align="center">

# BlockMind

**Per-paragraph isolated AI study threads for Obsidian — with hierarchical stage memory, prompt-cached prefix forking, distilled knowledge cards, bridge learning, Jupyter Notebook support, and a local SQLite MCP server.**

[![GitHub Release](https://img.shields.io/github/v/release/aarchyyy/obsidian-blockmind?style=flat-square&color=7C3AED)](https://github.com/aarchyyy/obsidian-blockmind/releases)
[![CI](https://github.com/aarchyyy/obsidian-blockmind/actions/workflows/ci.yml/badge.svg)](https://github.com/aarchyyy/obsidian-blockmind/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/github/license/aarchyyy/obsidian-blockmind?style=flat-square)](./LICENSE)
[![Obsidian](https://img.shields.io/badge/Obsidian-%3E%3D1.5.0-7C3AED?style=flat-square)](https://obsidian.md)

[English](./README.md) · [简体中文](./README.zh-CN.md)

</div>

---

## Why BlockMind?

Long technical notes, papers, and notebooks are rarely read linearly—you want to interrogate a single equation, bullet point, or code cell in depth without turning your note into a wall of AI chat or polluting questions on paragraph B with unrelated chat from paragraph A. At the same time, you still want your insights to accumulate into a reusable personal knowledge graph that bridges prior takeaways into new questions—both inside Obsidian and from external coding/research agents via MCP.

**BlockMind** attaches independent, foldable AI conversation cards directly beneath individual blocks (`paragraph`, `list-item`, `heading`, `code`, `math`, `blockquote`, `callout`, `table`, and `.ipynb` cells), keeps sibling blocks in the same section sharing a **deterministic Stage-Base Prefix** so **Prompt Prefix Caching** stays hot, and automatically distills Q&A threads into structured Markdown knowledge cards synced with a local SQLite + FTS5 engine.

---

## Key Features

- **Per-Block Isolated Threads & Lazy Anchoring**
  - Hover or click any Markdown block or Jupyter Notebook cell to open a zero-layout-shift `+ Chat` composer—your source note stays untouched until you send your first question.
  - Lazily injects compact `^ai-xxxxxx` block IDs (`cell-<id>` for `.ipynb`, spacing tables safely), recovers moved or edited blocks via normalized text fingerprints and trigram similarity, and alerts the model if the anchored paragraph changed.
- **Stage-Base Prefix Forking (Prompt Caching Ready)**
  - Separates every prompt into a deterministic, byte-identical `stablePrefix` (system guidelines, `_ai_memory.md`, project skeleton, prior section summaries, and current stage/note context) and a per-turn `forkSuffix` (`turnContextMessage` for dynamic bridge recalls + target block, stale diff, and pruned block history).
  - Supports four memory modes per thread: `auto` (degrades long notes above `stageDegradeThresholdTokens` to stage summaries), `project`, `stage`, and `section`.
- **Distilled Knowledge Base & Bridge Learning ("以旧带新")**
  - Automatically distills conversations in the background (or on demand via `backfill-project-knowledge`) into lossless `blockmind-card/v1` Markdown cards under `_ai_threads/_knowledge/`, preserving manual body edits and custom sections.
  - Recalls relevant prior Q&A cards into `turnContextMessage` via **3-way Hybrid Retrieval** (lexical BM25/FTS5 + directed concept dependency graph with `prerequisite` / `extends` / `contrasts` / `applies` edges + optional embedding vector RRF with `weakCardBoost`), keeping `stablePrefix` cache-stable.
- **Per-Project Learning Profiles (`.blockmind.json`)**
  - Configure each project with a visual modal (`ProjectProfileEditModal` in Settings) supporting 5 teaching style presets (`bridge-first`, `feynman`, `deep-derivation`, `defense-drill`, `socratic`), custom `distillFocus`, `recallTopK`, `maxBridgeTokens`, `weakCardBoost`, and optional embedding provider/model settings.
- **Local SQLite MCP Server (`blockmind-mcp`) & Antigravity / Codex Agent Kits**
  - Ships a standalone stdio MCP server built on Node.js `>= 22.13` built-in `node:sqlite` + FTS5 + Float32 BLOB embeddings (zero native C++ addons) with two-tier storage routing (global `~/.blockmind/vault` or bound Obsidian Vault, plus automatic project-local `.blockmind.json` override) and incremental `mtimeMs + size` sync.
  - Exposes **9 model tools** (`recall_prior_qa`, `trace_concept_chain`, `distill_qa`, `list_knowledge_cards`, `update_card_mastery`, `get_project_profile`, `sync_vault`, `configure_learning_profile`, `open_workbench`) plus **4 App-only tools** (`visibility: ["app"]`, zero prompt-token overhead) backing a self-contained **3-in-1 Antigravity MCP App Workbench** (Knowledge Cards · Interactive SVG Concept Graph · 2-Tier Config & Presets).
  - Packages ready-to-install **Antigravity Plugin** (`dist/plugin-antigravity/`) and **Codex Kit** (`dist/codex-kit/`) bundles with 5 shared skills (`blockmind-{study,quiz,distill,review,config}`), 5 scenario presets (`general`, `codebase`, `paper`, `defense`, `feynman`), and low-friction `AGENTS.md` rules.
- **Multi-Provider Streaming, Dual-Model Routing & 5 Read-Only Tools**
  - Built-in adapters for **OpenAI** (including `o*` / `gpt-5` `max_completion_tokens`), **DeepSeek** (preserving `reasoning_content` across tool turns), **Anthropic Claude** (incremental cache breakpoints), **Google Gemini** (`x-goog-api-key` + `thoughtSignature`), and local **Ollama**, plus custom endpoints.
  - Route main Q&A to `chatModel` and summarization/distillation/compaction to `summaryModel` (falling back to `chatModel` if `summaryModel` has no key), with 5 strictly read-only project tools: `list_project_files`, `search_project_notes`, `read_note_section`, `recall_prior_qa`, and `trace_concept_chain`.
- **Active Learning & Review Sidebar**
  - Intra-block branching, cross-block/stage forking (`⑂`), Mastery Check (`unassessed` / `learning` / `shaky` / `mastered`), `@` cross-thread citations, selection quoting, Distill-to-Note / `_ai_memory.md` modals, and a 4-tab Review Sidebar (**Pinned Thread**, **Note Q&A Outline**, **Global Search**, and **Knowledge Base** with Orphan Recovery).

---

## Architecture

```mermaid
flowchart TB
    subgraph Views["Obsidian Views"]
        LP["Live Preview<br/>(CodeMirror 6)"]
        RV["Reading View<br/>(Post-Processor)"]
        NB["Jupyter Notebook<br/>(.ipynb Cell Bridge)"]
        SB["Review Sidebar<br/>(Pinned · Outline · Search · Knowledge)"]
    end

    subgraph Core["Anchor & Thread State"]
        BP["blockParser &<br/>notebookParser"]
        BAE["blockAnchorEngine<br/>(^ai-xxxxxx · Fingerprint)"]
        TM["ThreadManager<br/>(Branches · Locks · Streams)"]
        SS["SidecarStore<br/>(_ai_threads/*.md)"]
    end

    subgraph Knowledge["Distilled Knowledge & Hybrid Retrieval"]
        DS["DistillService &<br/>cardFormat (.md cards)"]
        KS["KnowledgeStore &<br/>HybridRetriever (BM25 + Graph + RRF)"]
        PF["ProfileResolver<br/>(.blockmind.json)"]
    end

    subgraph MemoryLLM["Hierarchical Memory & LLM"]
        PR["projectResolver &<br/>SummaryService"]
        CA["ContextAssembler<br/>(stablePrefix + turnContext + forkSuffix)"]
        OR["ChatOrchestrator &<br/>5 Read-Only Tools"]
        PRV["OpenAI · DeepSeek · Claude<br/>Gemini · Ollama"]
    end

    subgraph MCP["External Agent Bridge (Node >= 22.13)"]
        MS["blockmind-mcp.mjs<br/>(Content-Length / NDJSON)"]
        SQ["SqliteKnowledgeStore<br/>(node:sqlite FTS5 + BLOB)"]
        VS["vaultSync<br/>(_ai_threads/_knowledge/ ↔ SQLite)"]
    end

    Views --> TM
    LP & RV & NB --> BP
    TM <--> BAE & SS
    TM --> DS & OR
    DS <--> KS & PF
    OR --> CA --> PR & KS & PF
    OR <--> PRV
    MS --> SQ <--> VS
    VS <-.-> DS
```

---

## Installation

### Option 1: Install via BRAT (Recommended)

1. Install and enable the [BRAT](https://github.com/TfTHacker/obsidian42-brat) community plugin in Obsidian.
2. Open **Settings → BRAT → Add Beta plugin**.
3. Enter `aarchyyy/obsidian-blockmind` and click **Add Plugin**.
4. Enable **BlockMind** under **Settings → Community plugins**.

### Option 2: Manual Installation from GitHub Releases

1. Download `main.js`, `manifest.json`, and `styles.css` from the [latest release](https://github.com/aarchyyy/obsidian-blockmind/releases/latest).
2. Create `<YourVault>/.obsidian/plugins/obsidian-blockmind/` and copy the three files into it.
3. Reload Obsidian and enable **BlockMind** under **Settings → Community plugins**.

### Option 3: Build from Source

Requires **Node.js `>= 22.13.0`** (for the MCP SQLite build & tests):

```bash
git clone https://github.com/aarchyyy/obsidian-blockmind.git
cd obsidian-blockmind
npm install
npm run build
npm run link-vault -- "/path/to/your/ObsidianVault"
```

Pass `--copy` if you prefer copying files instead of symlinking.

---

## Local SQLite MCP Server & Antigravity / Codex Integration

BlockMind ships both a standalone stdio MCP server (`blockmind-mcp.mjs`) and turnkey distribution kits for **Antigravity** (with a self-contained 3-in-1 MCP App side-pane workbench) and **Codex** (in [GitHub Releases](https://github.com/aarchyyy/obsidian-blockmind/releases/latest) or built from source):

```bash
# Build & install locally into Antigravity, Codex, or both (Node.js >= 22.13)
npm run install:antigravity
npm run install:codex
npm run install:all

# Optional: bind your existing Obsidian Vault so Obsidian, Antigravity & Codex share one knowledge base
node scripts/install-local.mjs --target all --copy --vault "/path/to/your/ObsidianVault"
```

Or register `blockmind-mcp.mjs` manually in any MCP client:

```json
{
  "mcpServers": {
    "blockmind": {
      "command": "node",
      "args": [
        "/path/to/blockmind-mcp.mjs",
        "--vault",
        "/path/to/your/ObsidianVault"
      ]
    }
  }
}
```

- **Two-tier config & 5 presets**: Resolves `DEFAULT → preset (general|codebase|paper|defense|feynman) → ~/.blockmind/config.json → <project>/.blockmind.json`, and auto-reads Obsidian `data.json` when bound to an Obsidian Vault.
- **MCP tools**: 9 model tools (`recall_prior_qa`, `trace_concept_chain`, `distill_qa`, `list_knowledge_cards`, `update_card_mastery`, `get_project_profile`, `sync_vault`, `configure_learning_profile`, `open_workbench`) and 4 App-only UI tools (`app_workbench_state`, `app_get_card`, `app_mutate_card`, `app_save_config`).

---

## Quick Start

1. Open **Settings → BlockMind** and configure an API key for OpenAI, DeepSeek, Anthropic, Gemini, or point to a local Ollama server (`http://127.0.0.1:11434/v1`).
2. Click **Test Connection (测试连通)** to verify your provider and assign your **Chat Model** and **Summary Model**.
3. Open any Markdown note or `.ipynb` file, hover over a paragraph or cell, and click **`+ Chat`** (or run the command **`在当前段落 / Notebook 单元格下添加对话`**).
4. Optionally create an `_ai_memory.md` file or click **Edit `.blockmind.json`** in Settings to customize teaching style, distillation focus, and bridge recall behavior per project.

---

## Commands & Shortcuts

### Obsidian Commands & Context Menu

| Command / Entry | Description |
| --- | --- |
| Ribbon Sparkles Icon / `open-blockmind-sidebar` | Open the BlockMind right-hand review sidebar |
| `ask-ai-at-cursor-block` | Open or focus the thread card under the current cursor block or Notebook cell |
| `mastery-check-at-cursor-block` | Start a Mastery Check quiz on the current block or Notebook cell |
| `expand-all-threads-in-note` | Expand all anchored thread cards in the active note |
| `collapse-all-threads-in-note` | Collapse all thread cards in the active note |
| `backfill-project-knowledge` | Batch-distill existing threads in the current project into knowledge cards |
| Editor Right-Click Menu (`✦ 在此段落向 AI 提问 (BlockMind)`) | Ask AI about the current block (automatically quoting selected text) |

### Thread Card & Modal Shortcuts

| Shortcut | Action |
| --- | --- |
| `Enter` | Send message (ignored during IME composition) |
| `Shift + Enter` | Insert a newline |
| `Tab` (when input is empty) | Insert the first configured Quick Prompt preset |
| `Escape` | Close an unsent ephemeral composer or collapse the active card |
| `Cmd/Ctrl + Enter` (in Distill / Memory modals) | Confirm and write to note or `_ai_memory.md` |

---

## Memory Modes & Project Scoping

| Memory Mode | Context Included in `stablePrefix` | Best For |
| --- | --- | --- |
| `auto` *(default)* | Full note below `stageDegradeThresholdTokens` (default `12000` tokens), automatically degrading to prior-section summaries + current section on long notes | General study across short and long notes |
| `project` | Project memory file (`_ai_memory.md`) + project global skeleton + full current note | Deep synthesis across multiple files |
| `stage` | Project memory file + compressed prior-section summaries + current top-level section | Long papers, textbooks, or large notebooks |
| `section` | Project memory file + current section only | Fast, focused Q&A on an isolated section |

Project boundaries can be configured in settings as **Whole Vault**, **Top-Level Folders**, or **Custom Folders**, with custom `ignoredFolders` (default: `.trash`, `templates`) and automatic exclusion of `_ai_threads/`, `.obsidian/`, and `.ipynb_checkpoints/`.

---

## Project Structure

```text
obsidian-blockmind/
├── agent-kit/         # Shared Skills (5), low-friction AGENTS.md & Antigravity plugin manifest/assets
├── src/
│   ├── anchor/        # Markdown block parser, fingerprint matching & lazy ^ai-xxxxxx anchoring
│   ├── app/           # Self-contained 3-in-1 MCP App Workbench (Cards · SVG Graph · Config)
│   ├── core/          # ThreadManager state machine, locks, branching & streaming lifecycle
│   ├── editor/        # Live Preview (CodeMirror 6), Reading View & .ipynb Notebook integrations
│   ├── knowledge/     # Knowledge cards, auto-distillation, layered .blockmind.json profiles & hybrid retrieval
│   ├── llm/           # Orchestrator, 5 read-only project tools, transport & provider adapters
│   ├── mcp/           # Node >= 22.13 SQLite + FTS5 stdio MCP server, scopeResolver, vaultSync & MCP App resources
│   ├── memory/        # ContextAssembler (Stage-Base Prefix Forking), ProjectResolver & SummaryService
│   ├── notebook/      # Jupyter .ipynb parser and cell output extractor
│   ├── retrieval/     # Hybrid CJK/identifier tokenizer & BM25 index
│   ├── storage/       # Lossless Markdown sidecar serializer/parser (_ai_threads/)
│   ├── types/         # Core domain models and default settings
│   ├── ui/            # ThreadCardView, 4-tab Review Sidebar, SettingsTab & Modals
│   ├── utils/         # Pure-JS SHA-256, CommonMark fence state machine, path & token helpers
│   └── main.ts        # Obsidian Plugin entry point
├── tests/             # Vitest unit tests (17 suites, 74 tests) & Obsidian runtime mocks
├── scripts/           # link-vault.mjs, version-bump.mjs, build-kits.mjs & install-local.mjs
├── esbuild.config.mjs # Obsidian plugin bundle config (mobile-safe, zero static Node builtins)
├── esbuild.mcp.mjs    # Standalone MCP server bundle config
├── esbuild.app.mjs    # Single-file self-contained MCP App HTML bundle config
├── manifest.json      # Obsidian plugin manifest
├── versions.json      # Obsidian version compatibility map
└── styles.css         # Plugin theme-aware styles
```

---

## Development & Testing

```bash
npm run dev         # Watch & rebuild main.js with esbuild
npm run typecheck   # Run TypeScript compiler checks
npm test            # Run Vitest suite (tests/**/*.test.ts)
npm run build       # Typecheck + production plugin bundle + dist/blockmind-mcp.mjs
npm run build:mcp   # Build only dist/blockmind-mcp.mjs
npm run build:app   # Build single-file MCP App workbench (dist/workbench.html)
npm run build:kits  # Build Antigravity plugin & Codex kit distribution bundles
```

For contributor workflow, release tagging rules, and security details, see [CONTRIBUTING.md](./CONTRIBUTING.md) and [SECURITY.md](./SECURITY.md).

---

## License

[MIT](./LICENSE) © 2026 Archy

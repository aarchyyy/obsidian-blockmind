<div align="center">

# BlockMind

**Per-paragraph isolated AI study threads for Obsidian — with hierarchical stage memory, prompt-cached prefix forking, Jupyter Notebook support, and Markdown sidecar review.**

[![GitHub Release](https://img.shields.io/github/v/release/aarchyyy/obsidian-blockmind?style=flat-square&color=7C3AED)](https://github.com/aarchyyy/obsidian-blockmind/releases)
[![CI](https://github.com/aarchyyy/obsidian-blockmind/actions/workflows/ci.yml/badge.svg)](https://github.com/aarchyyy/obsidian-blockmind/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/github/license/aarchyyy/obsidian-blockmind?style=flat-square)](./LICENSE)
[![Obsidian](https://img.shields.io/badge/Obsidian-%3E%3D1.5.0-7C3AED?style=flat-square)](https://obsidian.md)

[English](./README.md) · [简体中文](./README.zh-CN.md)

</div>

---

## Why BlockMind?

Long technical notes, papers, and notebooks are rarely read linearly—you want to interrogate a single equation, bullet point, or code cell in depth without turning your note into a wall of AI chat or polluting questions on paragraph B with unrelated chat from paragraph A.

**BlockMind** attaches independent, foldable AI conversation cards directly beneath individual blocks (`paragraph`, `list-item`, `heading`, `code`, `math`, `blockquote`, `callout`, `table`, and `.ipynb` cells) while sharing a **deterministic Stage-Base Prefix** across sibling blocks in the same section so **Prompt Prefix Caching** stays hot and cross-thread chat never leaks.

---

## Key Features

- **Per-Block Isolated Threads & Lazy Anchoring**
  - Hover any Markdown block or Jupyter Notebook cell to open an ephemeral `+ Chat` composer—your source note stays untouched until you send your first question.
  - Lazily injects compact `^ai-xxxxxx` block IDs (`cell-<id>` for `.ipynb`), recovers moved or edited blocks via normalized text fingerprints and trigram similarity, and alerts the model if the anchored paragraph changed.
- **Stage-Base Prefix Forking (Prompt Caching Ready)**
  - Separates every prompt into a deterministic, byte-identical `stablePrefix` (system guidelines, `_ai_memory.md`, project skeleton, prior section summaries, and current stage context) and an isolated `forkSuffix` (target block, stale diff, and that block's own pruned history).
  - Supports four memory modes per thread: `auto` (degrades long notes above `stageDegradeThresholdTokens` to stage summaries), `project`, `stage`, and `section`.
- **Controllable Project Memory & Strict Isolation**
  - Recognizes `_ai_memory.md` (customizable) as persistent, human-curated project context (like a `CLAUDE.md` for your study vault).
  - Stores all threads as human-readable, YAML-frontmattered Markdown sidecar files under `_ai_threads/`, while strictly excluding `_ai_threads/` and `.obsidian/` from BM25 indexing, summaries, and LLM tools.
- **Multi-Provider Streaming & Dual-Model Routing**
  - Built-in adapters for **OpenAI** (and OpenAI-compatible APIs), **DeepSeek**, **Anthropic Claude**, **Google Gemini**, and local **Ollama**, plus custom endpoints.
  - Route heavy Q&A/tool calls to a flagship `chatModel` and route background summarization & thread compaction to a low-cost `summaryModel`.
- **Read-Only Project Retrieval Tools**
  - Hybrid CJK + code-identifier `BM25Index` with 1-hop wikilink boost (`metadataCache.resolvedLinks`).
  - Bounded tool loop (`list_project_files`, `search_project_notes`, `read_note_section`) with automatic pruning of old raw tool payloads.
- **Active Learning & Review Workflows**
  - **Branching & Cross-Block Forking (`⑂`)**: Fork from any assistant turn within a block or fork insights from another paragraph in the same stage.
  - **Mastery Check**: Generate targeted quiz questions and evaluate your understanding across `unassessed`, `learning`, `shaky`, and `mastered`.
  - **Cross-Thread Citations (`@`) & Selection Quotes**: Quote highlighted text or reference conclusions from other threads.
  - **Distill to Note / Memory**: Save refined takeaways back into your Markdown note (as a collapsible callout or sub-bullet) or append persistent insights to `_ai_memory.md`.
  - **Right-Hand Review Sidebar**: Switch between a wide **Pinned Thread** view, **Note Q&A Outline** (with Mastery filters), **Global Search**, and **Orphan Recovery**.

---

## Architecture

```mermaid
flowchart TB
    subgraph Views["Obsidian Views"]
        LP["Live Preview<br/>(CodeMirror 6 Extension)"]
        RV["Reading View<br/>(Markdown Post-Processor)"]
        NB["Jupyter Notebook<br/>(.ipynb Cell Bridge)"]
        SB["Review Sidebar<br/>(Pinned · Outline · Search)"]
    end

    subgraph Core["Anchor & Thread State"]
        BP["blockParser &<br/>notebookParser"]
        BAE["blockAnchorEngine<br/>(^ai-xxxxxx · Fingerprint)"]
        TM["ThreadManager<br/>(Branches · Locks · Streams)"]
        SS["SidecarStore<br/>(_ai_threads/*.md)"]
    end

    subgraph Context["Hierarchical Memory & Retrieval"]
        PR["projectResolver<br/>(_ai_memory.md · Scope)"]
        SUM["SummaryService &<br/>SummaryCacheStore"]
        BM["BM25Index<br/>(CJK + Identifier + 1-hop)"]
        CA["ContextAssembler<br/>(stablePrefix + forkSuffix)"]
    end

    subgraph LLM["Orchestration & Providers"]
        OR["ChatOrchestrator &<br/>Read-Only Project Tools"]
        PRV["OpenAI · DeepSeek · Claude<br/>Gemini · Ollama"]
    end

    Views --> TM
    LP & RV --> BP
    NB --> BP
    TM <--> BAE
    TM <--> SS
    TM --> OR
    OR --> CA
    CA --> PR & SUM & BM
    OR <--> PRV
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

```bash
git clone https://github.com/aarchyyy/obsidian-blockmind.git
cd obsidian-blockmind
npm install
npm run build
npm run link-vault -- "/path/to/your/ObsidianVault"
```

Pass `--copy` if you prefer copying files instead of symlinking.

---

## Quick Start

1. Open **Settings → BlockMind** and configure an API key for OpenAI, DeepSeek, Anthropic, Gemini, or point to a local Ollama server (`http://127.0.0.1:11434/v1`).
2. Click **Test Connection (测试连通)** to verify your provider and assign your **Chat Model** and **Summary Model**.
3. Open any Markdown note or `.ipynb` file, hover over a paragraph or cell, and click **`+ Chat`** (or run the command **`在当前段落 / Notebook 单元格下添加对话`**).
4. Optionally create an `_ai_memory.md` file at your project root for persistent terminology, definitions, and study preferences.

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

Project boundaries can be configured in settings as **Whole Vault**, **Top-Level Folders**, or **Custom Folders**, with custom `ignoredFolders` (default: `.trash`, `templates`).

---

## Project Structure

```text
obsidian-blockmind/
├── src/
│   ├── anchor/        # Markdown block parser, fingerprint matching & lazy ^ai-xxxxxx anchoring
│   ├── core/          # ThreadManager state machine, locks, branching & streaming lifecycle
│   ├── editor/        # Live Preview (CodeMirror 6), Reading View & .ipynb Notebook integrations
│   ├── llm/           # Orchestrator, read-only project tools, transport & provider adapters
│   ├── memory/        # ContextAssembler (Stage-Base Prefix Forking), ProjectResolver & SummaryService
│   ├── notebook/      # Jupyter .ipynb parser and cell output extractor
│   ├── retrieval/     # Hybrid CJK/identifier tokenizer & BM25 index
│   ├── storage/       # Lossless Markdown sidecar serializer/parser (_ai_threads/)
│   ├── types/         # Core domain models and default settings
│   ├── ui/            # ThreadCardView, Review Sidebar, SettingsTab & Modals
│   ├── utils/         # Pure-JS SHA-256, CommonMark fence state machine, path & token helpers
│   └── main.ts        # Obsidian Plugin entry point
├── tests/             # Vitest unit tests & Obsidian runtime mocks
├── scripts/           # link-vault.mjs & version-bump.mjs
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
npm run build       # Typecheck + minified production bundle
```

For contributor workflow, release tagging rules, and security details, see [CONTRIBUTING.md](./CONTRIBUTING.md) and [SECURITY.md](./SECURITY.md).

---

## License

[MIT](./LICENSE) © 2026 Archy

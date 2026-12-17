# Changelog

All notable changes to **BlockMind** (`obsidian-blockmind`) will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.2.0] - 2026-12-17

### Added
- **Distilled Knowledge Base (`_ai_threads/_knowledge/`, `blockmind-card/v1`)**: Background auto-distillation after Q&A turns and manual batch backfill (`backfill-project-knowledge`), lossless Markdown cards that preserve manual body edits and custom sections via `content_hash` arbitration, and a dedicated **Knowledge Base** tab in the Review Sidebar with project filtering and two-step delete confirmation.
- **Bridge Learning ("以旧带新") & 3-Way Hybrid Retrieval**: Automatically recalls relevant prior Q&A cards via lexical BM25/FTS5, directed concept dependency graph (`prerequisite`, `extends`, `contrasts`, `applies`), and optional embedding vector RRF with `weakCardBoost`, injecting recalls into `turnContextMessage` so `stablePrefix` prompt caching remains intact.
- **Per-Project Learning Profiles (`.blockmind.json`)**: Visual `ProjectProfileEditModal` in Settings supporting 5 teaching style presets (`bridge-first`, `feynman`, `deep-derivation`, `defense-drill`, `socratic`), custom `distillFocus`, `recallTopK`, `maxBridgeTokens`, `weakCardBoost`, and optional embedding configuration.
- **Standalone Local SQLite MCP Server (`blockmind-mcp`)**: Built on Node.js `>= 22.13` built-in `node:sqlite` + FTS5 + Float32 BLOB embeddings with bidirectional incremental Vault Markdown ↔ SQLite sync, automatic `data.json` config discovery, chunk-safe `Content-Length` + NDJSON stdio framing, and 7 MCP tools (`recall_prior_qa`, `trace_concept_chain`, `distill_qa`, `list_knowledge_cards`, `update_card_mastery`, `get_project_profile`, `sync_vault`).
- **Two New LLM Project Tools**: Added `recall_prior_qa` and `trace_concept_chain` alongside `list_project_files`, `search_project_notes`, and `read_note_section`.
- **Test Coverage**: Expanded Vitest suite to 13 test files (59 tests), covering knowledge card formatting, hybrid retrieval, distillation/bridging, SQLite MCP server end-to-end, and real-world regression scenarios.

### Changed
- **Prompt Caching & Context Assembly**: Fixed `stablePrefix` ordering in project/auto mode, computed summary hashes after stripping `^ai-*` block anchors, and kept tool schemas while setting `toolChoice: "none"` on final tool rounds.
- **Multi-Provider Adapters**: Added OpenAI `o*`/`gpt-5` `max_completion_tokens` and non-SSE JSON fallback, DeepSeek `reasoning_content` tool-round pass-through, Anthropic incremental history cache breakpoints, and Gemini `x-goog-api-key` + `thoughtSignature` pass-through.
- **UI & Theme Polish**: Streamlined card header (moving memory mode and per-block model override into the `⋯` overflow bar), zero-height floating `+ Chat` trigger, and Obsidian light/dark theme alignment.

### Fixed
- **Anchoring & Editor Views**: Supported single-line `$$...$$` math blocks, safe blank-line padding around table `^ai-*` anchors, source-only `.ipynb` cell hashing/fingerprinting immune to cell output changes, drag-selection hover suppression in Live Preview, slot-level `<li>` updates in Reading View, and nested list duplicate hover bars.
- **Lifecycle, Concurrency & Transport**: Added `threadManager.dispose()`, live-editor priority in `ensureBlockAnchor`, fallback from `summaryModel` to `chatModel` when no summary API key is configured, mobile `AbortSignal` racing in `requestUrl`, retry/draft guards, IME composition protection, and `.ipynb_checkpoints` exclusion at any depth.

## [0.1.0] - 2026-12-17

### Added
- **Per-block isolated AI threads**: Inline Q&A cards anchored below individual Markdown paragraphs, list items, headings, code fences, math blocks (`$$...$$`), blockquotes, callouts, tables, and Jupyter Notebook (`.ipynb`) cells.
- **Lazy `^ai-xxxxxx` anchoring & fingerprint recovery**: Source notes remain clean until the first question is sent; moved or edited blocks recover via normalized text fingerprints and trigram similarity and surface stale-anchor edit notices.
- **Stage-Base Prefix Forking & hierarchical memory**: Deterministic 4-layer prompt assembly (`stablePrefix` + `forkSuffix`) supporting `auto`, `project`, `stage`, and `section` memory modes, `_ai_memory.md` project memory files, and automatic prompt prefix caching across OpenAI-compatible, DeepSeek, Anthropic Claude, and Google Gemini APIs.
- **Multi-provider streaming & dual-model routing**: Independent model assignment for main Q&A vs. low-cost summarization/compaction, plus built-in providers (OpenAI, DeepSeek, Anthropic Claude, Google Gemini, local Ollama) and custom provider support.
- **Read-only project retrieval tools**: Scoped `list_project_files`, `search_project_notes` (BM25 + CJK/code-identifier tokenizer + 1-hop wikilink boost), and `read_note_section` with strict exclusion of `_ai_threads/`.
- **Markdown sidecar persistence**: Human-readable, Obsidian-searchable thread documents saved under `_ai_threads/` with lossless YAML frontmatter and structured turn metadata.
- **Interactive study & review workflows**:
  - Live Preview CodeMirror extension, Reading View post-processor, and native `.ipynb` Notebook view bridge.
  - Intra-block branching and cross-block/stage forking (`⑂`).
  - `@` cross-thread reference picker and text-selection quoting.
  - Mastery Check (`unassessed`, `learning`, `shaky`, `mastered`) with quiz generation and answer evaluation.
  - Distill-to-note (`callout` or `sub-bullet` / markdown cell) and append-to-memory (`_ai_memory.md`) modals.
  - Right-hand review sidebar with Pinned Thread, Note Q&A Outline, Global Search, and Orphan Recovery.

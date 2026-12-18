# Changelog

All notable changes to **BlockMind** (`obsidian-blockmind`) will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.3.2] - 2026-12-19

### Fixed
- **Reading View Detached Mounting & Mixed-Block Pairing (`src/editor/readingViewProcessor.ts`)**: Removed the `!this.containerEl.isConnected` early bailout that caused detached Obsidian `MarkdownPostProcessor` sections to skip mounting; replaced exclusive list/non-list branching and `i > 0` skipping with independent list-item and 1-to-1 top-level DOM block pairing (`selectBlocksForSection`, `collectTopLevelNonListDomBlocks`, `pairNonListBlocksToDom`) so compact `<h3>` + `<p>` + `<ul>/<ol>`, wrapped tables (`.table-wrapper`), callouts, and trailing `^ai-*` anchors all mount reliably. Registered the Reading View post-processor with `sortOrder = 100` to run after Obsidian's built-in wrappers.
- **Resilient Sidebar Access & Reload Recovery (`src/main.ts`, `src/ui/settingsTab.ts`)**: Added a persistent `sparkles` top-bar view action button on every `MarkdownView` (works even when the left Ribbon is hidden via `showRibbon: false`), quietly restored a missing right-sidebar `blockmind-sidebar` tab on `onLayoutReady` (`active: false`) after plugin reload/upgrade, and added a quick "Open Sidebar" button in plugin settings.
- **Zero-Jitter `+ Chat` Overlay, Live Preview Hover Stability & `.md` Sync (`styles.css`, `src/editor/livePreviewExtension.ts`, `src/main.ts`)**: Converted `.blockmind-add-bar` in Live Preview and Reading View into a zero-height overlay (`height: 0; overflow: visible; z-index: 30;`) with high-specificity theme-proof button rules to eliminate 22px layout jitter and list hover oscillation; added `shouldClearHoverOnMouseLeave()` + 220ms leave debounce so opening context menus or switching to DevTools does not dismiss `+ Chat`; extended `handleFileChanged` to call `notifyExternalChange` for `.md` files as well as `.ipynb`. Added 15 new regression tests across `tests/readingViewProcessor.test.ts` and `tests/livePreview.test.ts` (19 suites / 93 tests total).

## [0.3.1] - 2026-12-19

### Fixed
- **`+ Chat` Hover Trigger Visibility & Styling (`styles.css`)**: Restored normal block flow (`height: auto; min-height: 22px; margin: 2px 0 4px 0;`) on `.blockmind-add-bar` to prevent zero-height block widget paint/overlap issues in Obsidian Live Preview and Reading View, and raised button selector specificity to `button.blockmind-add-btn` so Obsidian's default `button:not(.clickable-icon)` styles no longer override its height/background/contrast.
- **Live Preview Pointer Lookup & File-Switch Rebuilds (`src/editor/livePreviewExtension.ts`)**: Added `resolveLineFromPointer()` with a `posAtDOM` fallback for Live Preview block widgets (tables, callouts, math, embeds) when `posAtCoords` returns `null` or throws, rebuilt `blockMindField` when `editorInfoField.file?.path` changes, reset `lastHoverBlockStart` on file switch, and guarded async `rAF`/dispatch calls with connection checks. Added unit tests in `tests/livePreview.test.ts` (18 suites / 78 tests total).

## [0.3.0] - 2026-12-18

### Added
- **Antigravity 3-in-1 MCP App Workbench (`ui://blockmind/workbench.html`)**: Self-contained single-file HTML/CSS/JS workbench (`src/app/workbench.ts`, `src/app/graphRenderer.ts`, `esbuild.app.mjs`) with Knowledge Cards (inline edit/create, two-step delete, live mastery counts, `updateModelContext` & `sendMessage`), Interactive SVG Concept Dependency Graph (edge-clipped arrows, upstream/downstream highlighting), and 2-tier Configuration & Presets UI.
- **Two-Tier Layered Configuration & 5 Built-in Presets**: `resolveLayeredProfile()` merging `DEFAULT → preset (general|codebase|paper|defense|feynman) → ~/.blockmind/config.json → <project>/.blockmind.json`, plus `cardTemplate` custom section templates.
- **Two-Tier Scope Routing (`src/mcp/scopeResolver.ts`)**: Dynamic routing between global personal knowledge base (`~/.blockmind/vault` or bound Obsidian Vault) and project-local storage, backed by multi-store `StoreRegistry` and cross-project recall (`projectId = "*"`).
- **MCP Server Expansion**: Added `resources` capability, 2 new model tools (`configure_learning_profile`, `open_workbench`), and 4 App-only tools (`visibility: ["app"]`: `app_workbench_state`, `app_get_card`, `app_mutate_card`, `app_save_config`).
- **Antigravity Plugin & Codex Kit Distribution (`agent-kit/`, `scripts/build-kits.mjs`, `scripts/install-local.mjs`)**: 5 shared skills (`blockmind-{study,quiz,distill,review,config}`), low-friction `AGENTS.md` rules, one-command local installers (`npm run install:{antigravity,codex,all}`), and 4 new test suites (`scopeAndProfile`, `mcpAppAndTools`, `kitsPackaging`, `userJourneySimulation` — 17 suites / 74 tests total).

### Fixed
- **Concurrency & Performance**: Switched routine MCP read/write sync from full `forceSync` to incremental `mtimeMs + size` sync to eliminate unnecessary SQLite write-lock contention under concurrent Antigravity + Codex access, and fixed stdout drain before process exit for large (>64 KB) responses.
- **Cross-Project Recall & Config Clearing**: Fixed `traceConceptChain` returning empty for `projectId = "*"`, added automatic cross-project fallback when a new project has zero hits in global mode (while honoring explicit `cross_project: false`), fixed clearing optional config fields, and normalized Homebrew Cellar `node` paths to `/opt/homebrew/bin/node` in Codex `config.toml`.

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

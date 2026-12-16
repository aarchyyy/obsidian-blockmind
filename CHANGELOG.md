# Changelog

All notable changes to **BlockMind** (`obsidian-blockmind`) will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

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

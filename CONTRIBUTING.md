# Contributing to BlockMind

Thank you for your interest in contributing to **BlockMind** (`obsidian-blockmind`)!

## Prerequisites

- **Node.js** `>= 22.13.0` (required for built-in `node:sqlite` used by `blockmind-mcp` and `tests/mcpSqliteServer.test.ts`)
- **npm** (comes with Node.js)
- **Obsidian** `>= 1.5.0` for manual testing in a vault

## Local Development Setup

1. Clone the repository and install dependencies:

   ```bash
   git clone https://github.com/aarchyyy/obsidian-blockmind.git
   cd obsidian-blockmind
   npm install
   ```

2. Start watch mode (`esbuild` rebuilds `main.js` on file changes):

   ```bash
   npm run dev
   ```

3. Build both the Obsidian plugin (`main.js`) and the standalone MCP server (`dist/blockmind-mcp.mjs`), then link or copy the plugin artifacts (`main.js`, `manifest.json`, `styles.css`) into a test Obsidian vault:

   ```bash
   npm run build
   npm run link-vault -- "/path/to/your/TestVault"
   # Or copy instead of symlinking (e.g., on Windows or separate drives):
   npm run link-vault -- "/path/to/your/TestVault" --copy
   ```

4. Open the test vault in Obsidian, enable **BlockMind** under **Settings → Community plugins**, and reload Obsidian (or toggle the plugin off/on) after rebuilding.

## Verification Scripts

Before opening a pull request, run all checks locally:

```bash
npm run typecheck   # TypeScript strict check (tsc --noEmit --skipLibCheck)
npm test            # Vitest unit tests (tests/**/*.test.ts)
npm run build       # Production plugin bundle (main.js) + MCP server (dist/blockmind-mcp.mjs)
npm run build:mcp   # Build only dist/blockmind-mcp.mjs
npm run build:app   # Build single-file MCP App workbench (dist/workbench.html)
npm run build:kits  # Build Antigravity plugin & Codex kit bundles under dist/
npm run mcp -- --vault "/path/to/your/TestVault"  # Run local MCP stdio server
```

## Coding Conventions

- Keep `main.js`, `dist/`, and `data.json` untracked (`.gitignore` excludes them).
- Keep `main.js` mobile-safe: never statically import Node built-in modules (`fs`, `path`, `crypto`, `http`, `https`, `node:sqlite`, etc.) in Obsidian plugin code (`src/mcp/` is bundled separately via `esbuild.mcp.mjs`).
- Preserve strict project-boundary isolation: never allow `_ai_threads/`, `.obsidian/`, or `.ipynb_checkpoints/` files to enter `BM25Index`, `ContextAssembler`, or LLM note-reading tools.
- Preserve the `Stage-Base Prefix Forking` invariant in `src/memory/contextAssembler.ts`: `stablePrefix` must remain deterministic and byte-identical across sibling blocks in the same stage.
- Add or update Vitest unit tests under `tests/` when changing parser, anchoring, sidecar serialization, knowledge distillation, retrieval, MCP server, provider, or thread lifecycle logic.
- Follow [Conventional Commits](https://www.conventionalcommits.org/) for commit messages (`feat:`, `fix:`, `docs:`, `refactor:`, `test:`, `chore:`).

## Release Tagging Policy (Obsidian Standard)

Obsidian Community Plugins and BRAT expect semver tags **without** a leading `v` prefix (for example `0.2.0`).

- Do **not** create `v0.2.0` tags.
- To bump versions locally, use `npm version <patch|minor|major>` (which runs `scripts/version-bump.mjs` to update `manifest.json` and `versions.json`, and remember to align `serverInfo.version` in `src/mcp/server.ts`).
- Pushing a matching semver tag (e.g. `0.2.0`) triggers `.github/workflows/release.yml` to build and publish `main.js`, `manifest.json`, `styles.css`, and `dist/blockmind-mcp.mjs` as GitHub Release assets.

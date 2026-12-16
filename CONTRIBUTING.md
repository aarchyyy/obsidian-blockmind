# Contributing to BlockMind

Thank you for your interest in contributing to **BlockMind** (`obsidian-blockmind`)!

## Prerequisites

- **Node.js** `>= 18.0.0` (Node 20 LTS recommended)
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

3. Link or copy the built plugin artifacts (`main.js`, `manifest.json`, `styles.css`) into a test Obsidian vault:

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
npm run build       # Production bundle (writes git-ignored main.js)
```

## Coding Conventions

- Keep `main.js` and `data.json` untracked (`.gitignore` excludes them).
- Preserve strict project-boundary isolation: never allow `_ai_threads/` or `.obsidian/` files to enter `BM25Index`, `ContextAssembler`, or LLM project tools.
- Preserve the `Stage-Base Prefix Forking` invariant in `src/memory/contextAssembler.ts`: `stablePrefix` must remain deterministic and byte-identical across sibling blocks in the same stage.
- Add or update Vitest unit tests under `tests/` when changing parser, anchoring, sidecar serialization, retrieval, provider, or thread lifecycle logic.
- Follow [Conventional Commits](https://www.conventionalcommits.org/) for commit messages (`feat:`, `fix:`, `docs:`, `refactor:`, `test:`, `chore:`).

## Release Tagging Policy (Obsidian Standard)

Obsidian Community Plugins and BRAT expect semver tags **without** a leading `v` prefix (for example `0.1.0`, `0.2.0`).

- Do **not** create `v0.1.0` tags.
- To bump versions locally, use `npm version <patch|minor|major>` (which runs `scripts/version-bump.mjs` to update `manifest.json` and `versions.json`).
- Pushing a matching semver tag (e.g. `0.1.0`) triggers `.github/workflows/release.yml` to build and publish `main.js`, `manifest.json`, and `styles.css` as GitHub Release assets.

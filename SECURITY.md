# Security Policy

## Local Data & Privacy Model

BlockMind runs entirely on your own device inside Obsidian and (optionally) a local Node.js MCP subprocess:

- **API Keys**: Provider API keys are stored locally in your vault's `.obsidian/plugins/obsidian-blockmind/data.json` via Obsidian's `Plugin.saveData()` API. They are never logged, committed, or sent anywhere other than the provider Base URL you configured.
- **Zero Telemetry**: BlockMind does not collect analytics, usage metrics, crash reports, or third-party tracking.
- **Scoped Vault Access**: When project retrieval tools (`list_project_files`, `search_project_notes`, `read_note_section`, `recall_prior_qa`, `trace_concept_chain`) are enabled, they are strictly read-only and scoped to the resolved project directory while explicitly excluding `_ai_threads/`, `.obsidian/`, `.ipynb_checkpoints/`, and user-configured `ignoredFolders`.
- **Local SQLite & MCP Boundary**: When running `blockmind-mcp` (`dist/blockmind-mcp.mjs`), all knowledge-card data is stored locally inside `<Vault>/.obsidian/plugins/obsidian-blockmind/knowledge.sqlite` and served strictly over local stdio (`stdin`/`stdout`)—no network listening socket is opened, and vault file operations validate paths so they stay within `<Vault>/_ai_threads/_knowledge/`.
- **Network Transport**: LLM and optional embedding requests go directly from your Obsidian client (or local MCP process if embedding is enabled) to your configured provider endpoints (`fetch` with Obsidian `requestUrl` / Desktop Node HTTP fallback on CORS).

## Supported Versions

| Version | Supported |
| ------- | --------- |
| `0.3.x` | Yes       |
| `0.2.x` | Previous  |
| `0.1.x` | Previous  |

## Reporting a Vulnerability

If you discover a security or privacy issue (such as credential exposure, unintended cross-project or sidecar leakage, path traversal, or unsafe DOM rendering):

1. **Do not** disclose sensitive exploit details or private keys in a public issue.
2. Open a GitHub Security Advisory on [aarchyyy/obsidian-blockmind](https://github.com/aarchyyy/obsidian-blockmind/security/advisories) or contact the maintainer via the repository profile ([@aarchyyy](https://github.com/aarchyyy)).
3. Include reproduction steps, affected plugin version, and Obsidian platform details so the issue can be verified and patched quickly.

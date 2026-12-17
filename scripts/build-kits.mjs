import fs from "node:fs";
import path from "node:path";
import process from "node:process";

const ROOT = process.cwd();
const DIST = path.join(ROOT, "dist");
const MCP_BUNDLE = path.join(DIST, "blockmind-mcp.mjs");
const APP_HTML = path.join(DIST, "workbench.html");

const SKILLS_SRC = path.join(ROOT, "agent-kit", "skills");
const RULES_SRC = path.join(ROOT, "agent-kit", "rules", "AGENTS.md");
const AGY_SRC = path.join(ROOT, "agent-kit", "antigravity");

const AGY_OUT = path.join(DIST, "plugin-antigravity");
const CODEX_OUT = path.join(DIST, "codex-kit");

function assertExists(filePath, hint) {
  if (!fs.existsSync(filePath)) {
    throw new Error(`Missing required build artifact: ${filePath}. ${hint}`);
  }
}

function cleanDir(dirPath) {
  fs.rmSync(dirPath, { recursive: true, force: true });
  fs.mkdirSync(dirPath, { recursive: true });
}

function copyRecursive(src, dest) {
  const stat = fs.statSync(src);
  if (stat.isDirectory()) {
    fs.mkdirSync(dest, { recursive: true });
    for (const entry of fs.readdirSync(src)) {
      copyRecursive(path.join(src, entry), path.join(dest, entry));
    }
  } else {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(src, dest);
  }
}

function buildAntigravityPlugin() {
  cleanDir(AGY_OUT);

  // Manifest, MCP config, assets, README
  copyRecursive(AGY_SRC, AGY_OUT);

  // Binaries (MCP server + single-file MCP App HTML)
  const binDir = path.join(AGY_OUT, "bin");
  fs.mkdirSync(binDir, { recursive: true });
  fs.copyFileSync(MCP_BUNDLE, path.join(binDir, "blockmind-mcp.mjs"));
  fs.copyFileSync(APP_HTML, path.join(binDir, "workbench.html"));
  try {
    fs.chmodSync(path.join(binDir, "blockmind-mcp.mjs"), 0o755);
  } catch {
    // Ignore on non-POSIX platforms
  }

  // Shared skills + low-friction rule
  copyRecursive(SKILLS_SRC, path.join(AGY_OUT, "skills"));
  fs.mkdirSync(path.join(AGY_OUT, "rules"), { recursive: true });
  fs.copyFileSync(RULES_SRC, path.join(AGY_OUT, "rules", "AGENTS.md"));
}

function buildCodexKit() {
  cleanDir(CODEX_OUT);

  // Binary (single-file MCP server)
  const binDir = path.join(CODEX_OUT, "bin");
  fs.mkdirSync(binDir, { recursive: true });
  fs.copyFileSync(MCP_BUNDLE, path.join(binDir, "blockmind-mcp.mjs"));
  try {
    fs.chmodSync(path.join(binDir, "blockmind-mcp.mjs"), 0o755);
  } catch {
    // Ignore on non-POSIX platforms
  }

  // Shared skills + rule fragment
  copyRecursive(SKILLS_SRC, path.join(CODEX_OUT, "skills"));
  fs.copyFileSync(RULES_SRC, path.join(CODEX_OUT, "AGENTS.blockmind.md"));

  // Standalone Codex installer bundled inside codex-kit for external distribution
  const installerSource = fs.readFileSync(
    path.join(ROOT, "scripts", "install-local.mjs"),
    "utf8"
  );
  fs.writeFileSync(path.join(CODEX_OUT, "install.mjs"), installerSource, "utf8");

  const readme = `# BlockMind Kit for Codex

Lightweight customizable learning engine (shared MCP server + 5 Agent Skills + low-friction AGENTS rule). Shares the exact same personal knowledge hub (\`~/.blockmind/\` or your bound Obsidian Vault) with Antigravity.

## Install

\`\`\`bash
node install.mjs --target codex --copy
\`\`\`

Optional: bind an existing Obsidian Vault on install:

\`\`\`bash
node install.mjs --target codex --copy --vault "/path/to/your/ObsidianVault"
\`\`\`

## Uninstall

\`\`\`bash
node install.mjs --target codex --uninstall
\`\`\`
`;
  fs.writeFileSync(path.join(CODEX_OUT, "README.md"), readme, "utf8");
}

assertExists(MCP_BUNDLE, "Run `npm run build:mcp` first.");
assertExists(APP_HTML, "Run `npm run build:app` first.");

buildAntigravityPlugin();
buildCodexKit();

console.log(`[build:kits] Ready:`);
console.log(`  - Antigravity Plugin: ${AGY_OUT}`);
console.log(`  - Codex Kit:          ${CODEX_OUT}`);

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const MARKER_START = "<!-- blockmind:start -->";
const MARKER_END = "<!-- blockmind:end -->";

function expandHome(p) {
  if (!p) return p;
  if (p === "~") return os.homedir();
  if (p.startsWith("~/") || p.startsWith("~\\")) {
    return path.join(os.homedir(), p.slice(2));
  }
  return p;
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

export function upsertCodexTomlMcpServer(tomlText, serverName, command, args) {
  const lines = tomlText.split(/\r?\n/);
  const sectionHeader = `[mcp_servers.${serverName}]`;
  const subSectionPrefix = `[mcp_servers.${serverName}.`;
  const out = [];
  let skipping = false;

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
      if (trimmed === sectionHeader || trimmed.startsWith(subSectionPrefix)) {
        skipping = true;
        continue;
      }
      skipping = false;
    }
    if (!skipping) {
      out.push(lines[i]);
    }
  }

  while (out.length > 0 && out[out.length - 1].trim() === "") {
    out.pop();
  }

  if (command) {
    const serializedArgs = args.map((a) => JSON.stringify(a)).join(", ");
    if (out.length > 0) out.push("");
    out.push(sectionHeader);
    out.push(`command = ${JSON.stringify(command)}`);
    out.push(`args = [${serializedArgs}]`);
  }

  return `${out.join("\n")}\n`;
}

export function upsertManagedMarkdownBlock(existingText, blockContent) {
  const startIdx = existingText.indexOf(MARKER_START);
  const endIdx = existingText.indexOf(MARKER_END);

  let stripped = existingText;
  if (startIdx >= 0 && endIdx > startIdx) {
    const before = existingText.slice(0, startIdx).trimEnd();
    const after = existingText.slice(endIdx + MARKER_END.length).trimStart();
    stripped = [before, after].filter(Boolean).join("\n\n");
  }

  if (!blockContent) {
    return stripped ? `${stripped.trimEnd()}\n` : "";
  }

  const wrapped = `${MARKER_START}\n${blockContent.trim()}\n${MARKER_END}`;
  const trimmedBase = stripped.trimEnd();
  return trimmedBase ? `${trimmedBase}\n\n${wrapped}\n` : `${wrapped}\n`;
}

function configureVaultBinding(vaultPath, homeDir) {
  if (!vaultPath) return;
  const resolvedHome = path.resolve(
    expandHome(homeDir || process.env.BLOCKMIND_HOME || path.join(os.homedir(), ".blockmind"))
  );
  const resolvedVault = path.resolve(expandHome(vaultPath));
  fs.mkdirSync(resolvedHome, { recursive: true });
  const cfgPath = path.join(resolvedHome, "config.json");
  let current = {};
  if (fs.existsSync(cfgPath)) {
    try {
      current = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
    } catch {
      current = {};
    }
  }
  const next = {
    threadFolder: "_ai_threads",
    memoryFileName: "_ai_memory.md",
    defaultStorageMode: "global",
    globalProfile: { preset: "general", autoBridge: true, autoSuggestDistill: true },
    ...current,
    vaultPath: resolvedVault,
  };
  fs.writeFileSync(cfgPath, `${JSON.stringify(next, null, 2)}\n`, "utf8");
  console.log(`[blockmind] Bound global vaultPath -> ${resolvedVault} (${cfgPath})`);
}

function resolveKitPaths(scriptDir) {
  // Support running either from repo `scripts/install-local.mjs` or standalone `dist/codex-kit/install.mjs`
  const isStandaloneCodexKit =
    fs.existsSync(path.join(scriptDir, "bin", "blockmind-mcp.mjs")) &&
    fs.existsSync(path.join(scriptDir, "AGENTS.blockmind.md"));
  if (isStandaloneCodexKit) {
    return {
      antigravitySrc: null,
      codexSrc: scriptDir,
    };
  }
  const repoRoot = path.resolve(scriptDir, "..");
  return {
    antigravitySrc: path.join(repoRoot, "dist", "plugin-antigravity"),
    codexSrc: path.join(repoRoot, "dist", "codex-kit"),
  };
}

export function installAntigravity(options) {
  const { antigravitySrc, agyConfigDir, copy, uninstall } = options;
  const pluginsDir = path.join(agyConfigDir, "plugins");
  const targetDir = path.join(pluginsDir, "blockmind");

  if (uninstall) {
    if (fs.existsSync(targetDir) || fs.lstatSync(targetDir, { throwIfNoEntry: false })) {
      fs.rmSync(targetDir, { recursive: true, force: true });
      console.log(`[antigravity] Uninstalled plugin from ${targetDir}`);
    } else {
      console.log(`[antigravity] Plugin not installed at ${targetDir}`);
    }
    return { targetDir, removed: true };
  }

  if (!antigravitySrc || !fs.existsSync(path.join(antigravitySrc, "plugin.json"))) {
    throw new Error(
      `Antigravity plugin bundle not found at ${antigravitySrc}. Run \`npm run build:kits\` first.`
    );
  }

  fs.mkdirSync(pluginsDir, { recursive: true });
  fs.rmSync(targetDir, { recursive: true, force: true });

  if (copy) {
    copyRecursive(antigravitySrc, targetDir);
    console.log(`[antigravity] Copied plugin to ${targetDir}`);
  } else {
    fs.symlinkSync(antigravitySrc, targetDir, "dir");
    console.log(`[antigravity] Linked plugin ${targetDir} -> ${antigravitySrc}`);
  }
  return { targetDir, copied: Boolean(copy) };
}

export function installCodex(options) {
  const { codexSrc, codexDir, copy, uninstall } = options;
  const skillsDest = path.join(codexDir, "skills");
  const binDestDir = path.join(codexDir, "blockmind");
  const configTomlPath = path.join(codexDir, "config.toml");
  const agentsMdPath = path.join(codexDir, "AGENTS.md");

  if (uninstall) {
    if (fs.existsSync(skillsDest)) {
      for (const entry of fs.readdirSync(skillsDest)) {
        if (entry.startsWith("blockmind-")) {
          fs.rmSync(path.join(skillsDest, entry), { recursive: true, force: true });
        }
      }
    }
    fs.rmSync(binDestDir, { recursive: true, force: true });
    if (fs.existsSync(configTomlPath)) {
      const prev = fs.readFileSync(configTomlPath, "utf8");
      const next = upsertCodexTomlMcpServer(prev, "blockmind", null, []);
      fs.writeFileSync(configTomlPath, next, "utf8");
    }
    if (fs.existsSync(agentsMdPath)) {
      const prev = fs.readFileSync(agentsMdPath, "utf8");
      const next = upsertManagedMarkdownBlock(prev, null);
      fs.writeFileSync(agentsMdPath, next, "utf8");
    }
    console.log(`[codex] Uninstalled BlockMind from ${codexDir}`);
    return { codexDir, removed: true };
  }

  if (!codexSrc || !fs.existsSync(path.join(codexSrc, "bin", "blockmind-mcp.mjs"))) {
    throw new Error(
      `Codex kit not found at ${codexSrc}. Run \`npm run build:kits\` first.`
    );
  }

  fs.mkdirSync(codexDir, { recursive: true });
  fs.mkdirSync(skillsDest, { recursive: true });

  // 1. Place or reference MCP server binary
  let mcpEntryPath;
  if (copy) {
    fs.mkdirSync(binDestDir, { recursive: true });
    mcpEntryPath = path.join(binDestDir, "blockmind-mcp.mjs");
    fs.copyFileSync(path.join(codexSrc, "bin", "blockmind-mcp.mjs"), mcpEntryPath);
    try {
      fs.chmodSync(mcpEntryPath, 0o755);
    } catch {
      // Ignore on non-POSIX
    }
  } else {
    mcpEntryPath = path.resolve(codexSrc, "bin", "blockmind-mcp.mjs");
  }

  // 2. Install skills
  const skillsSrc = path.join(codexSrc, "skills");
  const installedSkills = [];
  for (const name of fs.readdirSync(skillsSrc)) {
    const srcSkill = path.join(skillsSrc, name);
    if (!fs.statSync(srcSkill).isDirectory()) continue;
    const dstSkill = path.join(skillsDest, name);
    fs.rmSync(dstSkill, { recursive: true, force: true });
    if (copy) {
      copyRecursive(srcSkill, dstSkill);
    } else {
      fs.symlinkSync(srcSkill, dstSkill, "dir");
    }
    installedSkills.push(name);
  }

  // 3. Upsert [mcp_servers.blockmind] in config.toml (with backup)
  const prevToml = fs.existsSync(configTomlPath)
    ? fs.readFileSync(configTomlPath, "utf8")
    : "";
  if (fs.existsSync(configTomlPath) && prevToml.trim()) {
    const backupPath = `${configTomlPath}.blockmind.bak`;
    if (!fs.existsSync(backupPath)) {
      fs.copyFileSync(configTomlPath, backupPath);
    }
  }
function resolveStableNodeCommand() {
  const exec = process.execPath || "";
  if (exec.includes("/Cellar/node/") && fs.existsSync("/opt/homebrew/bin/node")) {
    return "/opt/homebrew/bin/node";
  }
  if (exec.includes("/Cellar/node/") && fs.existsSync("/usr/local/bin/node")) {
    return "/usr/local/bin/node";
  }
  if (exec && /node(?:\.exe)?$/i.test(path.basename(exec))) {
    return exec;
  }
  return "node";
}

  const nodeCommand = resolveStableNodeCommand();
  const nextToml = upsertCodexTomlMcpServer(prevToml, "blockmind", nodeCommand, [
    mcpEntryPath,
  ]);
  fs.writeFileSync(configTomlPath, nextToml, "utf8");

  // 4. Upsert managed block in AGENTS.md
  const ruleText = fs.readFileSync(
    path.join(codexSrc, "AGENTS.blockmind.md"),
    "utf8"
  );
  const prevAgents = fs.existsSync(agentsMdPath)
    ? fs.readFileSync(agentsMdPath, "utf8")
    : "";
  const nextAgents = upsertManagedMarkdownBlock(prevAgents, ruleText);
  fs.writeFileSync(agentsMdPath, nextAgents, "utf8");

  console.log(
    `[codex] Installed MCP server (${mcpEntryPath}), ${installedSkills.length} skills, and AGENTS.md block into ${codexDir}`
  );
  return { codexDir, mcpEntryPath, installedSkills };
}

function parseArgs(argv) {
  const opts = {
    target: "all",
    copy: false,
    uninstall: false,
    vault: "",
    home: "",
    agyDir: path.join(os.homedir(), ".gemini", "config"),
    codexDir: path.join(os.homedir(), ".codex"),
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--target" && argv[i + 1]) opts.target = argv[++i];
    else if (a.startsWith("--target=")) opts.target = a.slice(9);
    else if (a === "--copy") opts.copy = true;
    else if (a === "--uninstall") opts.uninstall = true;
    else if (a === "--vault" && argv[i + 1]) opts.vault = argv[++i];
    else if (a.startsWith("--vault=")) opts.vault = a.slice(8);
    else if (a === "--home" && argv[i + 1]) opts.home = argv[++i];
    else if (a.startsWith("--home=")) opts.home = a.slice(7);
    else if (a === "--agy-dir" && argv[i + 1]) opts.agyDir = expandHome(argv[++i]);
    else if (a === "--codex-dir" && argv[i + 1]) opts.codexDir = expandHome(argv[++i]);
  }
  return opts;
}

function isMain() {
  try {
    if (!process.argv[1]) return false;
    return (
      path.resolve(fs.realpathSync(process.argv[1])) ===
      path.resolve(fs.realpathSync(fileURLToPath(import.meta.url)))
    );
  } catch {
    return false;
  }
}

if (isMain()) {
  const opts = parseArgs(process.argv.slice(2));
  const scriptDir = path.dirname(fileURLToPath(import.meta.url));
  const kits = resolveKitPaths(scriptDir);

  if (!opts.uninstall && opts.vault) {
    configureVaultBinding(opts.vault, opts.home);
  }

  if (opts.target === "antigravity" || opts.target === "all") {
    installAntigravity({
      antigravitySrc: kits.antigravitySrc,
      agyConfigDir: path.resolve(opts.agyDir),
      copy: opts.copy,
      uninstall: opts.uninstall,
    });
  }
  if (opts.target === "codex" || opts.target === "all") {
    installCodex({
      codexSrc: kits.codexSrc,
      codexDir: path.resolve(opts.codexDir),
      copy: opts.copy,
      uninstall: opts.uninstall,
    });
  }
}

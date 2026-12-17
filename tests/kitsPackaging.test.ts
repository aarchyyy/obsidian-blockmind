import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  installAntigravity,
  installCodex,
  upsertCodexTomlMcpServer,
  upsertManagedMarkdownBlock,
} from "../scripts/install-local.mjs";

const tmpDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const d of tmpDirs.splice(0)) {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

const ALLOWED_PLUGIN_FIELDS = new Set([
  "name",
  "displayName",
  "version",
  "description",
  "logo",
  "suggestedPrompts",
  "author",
  "homepage",
  "repository",
  "disabled",
]);

describe("Antigravity & Codex kit manifests and idempotent installers", () => {
  it("validates Antigravity plugin.json schema strictly", () => {
    const raw = JSON.parse(
      fs.readFileSync(
        path.resolve("agent-kit/antigravity/plugin.json"),
        "utf8"
      )
    ) as Record<string, unknown>;
    for (const key of Object.keys(raw)) {
      expect(ALLOWED_PLUGIN_FIELDS.has(key)).toBe(true);
    }
    expect(raw.name).toBe("blockmind");
    expect(Array.isArray(raw.suggestedPrompts)).toBe(true);
    expect((raw.suggestedPrompts as string[]).length).toBe(3);
  });

  it("upserts and removes Codex TOML MCP section without clobbering sibling tables", () => {
    const initial = `model = "gpt-5"\n\n[mcp_servers.node_repl]\ncommand = "node"\nargs = ["/a.js"]\n\n[features]\nfoo = true\n`;
    const added = upsertCodexTomlMcpServer(initial, "blockmind", "node", [
      "/path/blockmind-mcp.mjs",
    ]);
    expect(added).toContain("[mcp_servers.node_repl]");
    expect(added).toContain("[features]");
    expect(added).toContain("[mcp_servers.blockmind]");
    expect(added).toContain('args = ["/path/blockmind-mcp.mjs"]');

    // Idempotent second write
    const updated = upsertCodexTomlMcpServer(added, "blockmind", "node", [
      "/new/blockmind-mcp.mjs",
    ]);
    expect(updated.match(/\[mcp_servers\.blockmind\]/g)?.length).toBe(1);
    expect(updated).toContain('args = ["/new/blockmind-mcp.mjs"]');

    // Clean removal
    const removed = upsertCodexTomlMcpServer(updated, "blockmind", null, []);
    expect(removed).not.toContain("[mcp_servers.blockmind]");
    expect(removed).toContain("[mcp_servers.node_repl]");
    expect(removed).toContain("[features]");
  });

  it("upserts and removes AGENTS.md managed block cleanly", () => {
    const userRules = "# My Personal Rules\nAlways write tests.\n";
    const withBlock = upsertManagedMarkdownBlock(userRules, "## BlockMind\nRule text");
    expect(withBlock).toContain("Always write tests.");
    expect(withBlock).toContain("<!-- blockmind:start -->");
    expect(withBlock).toContain("Rule text");

    const updated = upsertManagedMarkdownBlock(withBlock, "## BlockMind\nUpdated");
    expect(updated.match(/<!-- blockmind:start -->/g)?.length).toBe(1);
    expect(updated).toContain("Updated");

    const cleaned = upsertManagedMarkdownBlock(updated, null);
    expect(cleaned).not.toContain("<!-- blockmind:start -->");
    expect(cleaned).toContain("Always write tests.");
  });

  it("installs and uninstalls both kits cleanly inside isolated temp dirs", () => {
    const agyDist = path.resolve("dist/plugin-antigravity");
    const codexDist = path.resolve("dist/codex-kit");
    if (!fs.existsSync(agyDist) || !fs.existsSync(codexDist)) {
      return;
    }

    const fakeAgy = makeTempDir("bm-fake-agy-");
    const fakeCodex = makeTempDir("bm-fake-codex-");
    fs.writeFileSync(
      path.join(fakeCodex, "config.toml"),
      '[mcp_servers.existing]\ncommand = "echo"\n',
      "utf8"
    );
    fs.writeFileSync(
      path.join(fakeCodex, "AGENTS.md"),
      "# Existing Codex Rules\n",
      "utf8"
    );

    installAntigravity({
      antigravitySrc: agyDist,
      agyConfigDir: fakeAgy,
      copy: true,
      uninstall: false,
    });
    expect(
      fs.existsSync(path.join(fakeAgy, "plugins", "blockmind", "plugin.json"))
    ).toBe(true);
    expect(
      fs.existsSync(
        path.join(fakeAgy, "plugins", "blockmind", "bin", "workbench.html")
      )
    ).toBe(true);

    installCodex({
      codexSrc: codexDist,
      codexDir: fakeCodex,
      copy: true,
      uninstall: false,
    });
    expect(
      fs.existsSync(
        path.join(fakeCodex, "skills", "blockmind-study", "SKILL.md")
      )
    ).toBe(true);
    expect(
      fs.readFileSync(path.join(fakeCodex, "config.toml"), "utf8")
    ).toContain("[mcp_servers.blockmind]");
    expect(
      fs.readFileSync(path.join(fakeCodex, "AGENTS.md"), "utf8")
    ).toContain("<!-- blockmind:start -->");

    installAntigravity({
      antigravitySrc: agyDist,
      agyConfigDir: fakeAgy,
      copy: true,
      uninstall: true,
    });
    expect(fs.existsSync(path.join(fakeAgy, "plugins", "blockmind"))).toBe(false);

    installCodex({
      codexSrc: codexDist,
      codexDir: fakeCodex,
      copy: true,
      uninstall: true,
    });
    expect(
      fs.existsSync(path.join(fakeCodex, "skills", "blockmind-study"))
    ).toBe(false);
    expect(
      fs.readFileSync(path.join(fakeCodex, "config.toml"), "utf8")
    ).not.toContain("[mcp_servers.blockmind]");
    expect(
      fs.readFileSync(path.join(fakeCodex, "config.toml"), "utf8")
    ).toContain("[mcp_servers.existing]");
  });
});

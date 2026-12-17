import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  DOMAIN_PRESETS,
  formatCardTemplateGuidance,
  resolveLayeredProfile,
} from "../src/knowledge/profileSchema";
import {
  loadGlobalConfig,
  resolveWorkspaceScope,
  saveGlobalConfig,
} from "../src/mcp/scopeResolver";
import { writeProjectProfileToDisk } from "../src/mcp/vaultSync";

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

describe("Layered learning profiles and domain presets", () => {
  it("merges DEFAULT -> preset -> globalOverride -> projectOverride cleanly", () => {
    const resolved = resolveLayeredProfile(
      { preset: "paper", recallTopK: 6 },
      { teachingStyle: "socratic", weakCardBoost: 1.8 }
    );
    expect(resolved.preset).toBe("paper");
    expect(resolved.teachingStyle).toBe("socratic");
    expect(resolved.recallTopK).toBe(6);
    expect(resolved.weakCardBoost).toBe(1.8);
    expect(resolved.cardTemplate?.extraSections?.length).toBeGreaterThan(0);
    expect(formatCardTemplateGuidance(resolved.cardTemplate)).toContain(
      "核心假设与推导步骤"
    );
  });

  it("allows project preset switch to override global preset defaults", () => {
    const resolved = resolveLayeredProfile(
      { preset: "paper" },
      { preset: "codebase", distillFocus: "自定义源码重点" }
    );
    expect(resolved.preset).toBe("codebase");
    expect(resolved.distillFocus).toBe("自定义源码重点");
    expect(
      resolved.cardTemplate?.extraSections?.some((s) =>
        s.heading.includes("核心调用链")
      )
    ).toBe(true);
    expect(Object.keys(DOMAIN_PRESETS)).toEqual([
      "general",
      "codebase",
      "paper",
      "defense",
      "feynman",
    ]);
  });
});

describe("Dual-scope workspace resolution", () => {
  it("defaults to global hub for normal code repos (zero git pollution)", () => {
    const homeDir = makeTempDir("bm-home-");
    const repoDir = makeTempDir("bm-repo-");

    const scope = resolveWorkspaceScope({
      workspacePath: repoDir,
      homeDir,
    });
    expect(scope.mode).toBe("global");
    expect(scope.vaultDir).toBe(path.join(homeDir, "vault"));
    expect(scope.dbPath).toBe(path.join(homeDir, "knowledge.sqlite"));
    expect(scope.projectId).toBe(path.basename(repoDir));
  });

  it("auto-takes over local mode when _ai_threads/_knowledge exists (Obsidian/local compat)", () => {
    const homeDir = makeTempDir("bm-home-");
    const obsidianVault = makeTempDir("bm-obs-");
    fs.mkdirSync(path.join(obsidianVault, ".obsidian"), { recursive: true });
    fs.mkdirSync(path.join(obsidianVault, "_ai_threads", "_knowledge"), {
      recursive: true,
    });

    const scope = resolveWorkspaceScope({
      workspacePath: obsidianVault,
      homeDir,
    });
    expect(scope.mode).toBe("local");
    expect(scope.isObsidianVault).toBe(true);
    expect(scope.vaultDir).toBe(obsidianVault);
    expect(scope.dbPath).toBe(
      path.join(
        obsidianVault,
        ".obsidian",
        "plugins",
        "obsidian-blockmind",
        "knowledge.sqlite"
      )
    );
  });

  it("honors explicit project storage='local' and global vaultPath binding", () => {
    const homeDir = makeTempDir("bm-home-");
    const boundVault = makeTempDir("bm-bound-obs-");
    fs.mkdirSync(path.join(boundVault, ".obsidian"), { recursive: true });

    saveGlobalConfig(
      {
        vaultPath: boundVault,
        globalProfile: { preset: "feynman" },
      },
      homeDir
    );
    expect(loadGlobalConfig(homeDir).vaultPath).toBe(boundVault);

    const repoGlobal = makeTempDir("bm-repo-g-");
    const gScope = resolveWorkspaceScope({ workspacePath: repoGlobal, homeDir });
    expect(gScope.mode).toBe("global");
    expect(gScope.vaultDir).toBe(boundVault);
    expect(gScope.isObsidianVault).toBe(true);
    expect(gScope.profile.preset).toBe("feynman");

    const repoLocal = makeTempDir("bm-repo-l-");
    writeProjectProfileToDisk(repoLocal, {
      storage: "local",
      preset: "codebase",
      projectId: "custom-proj",
    });
    const lScope = resolveWorkspaceScope({ workspacePath: repoLocal, homeDir });
    expect(lScope.mode).toBe("local");
    expect(lScope.vaultDir).toBe(repoLocal);
    expect(lScope.projectId).toBe("custom-proj");
    expect(lScope.profile.preset).toBe("codebase");
    expect(lScope.dbPath).toBe(
      path.join(repoLocal, ".blockmind", "knowledge.sqlite")
    );
  });
});

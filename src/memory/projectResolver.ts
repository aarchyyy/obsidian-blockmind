import { App, TFile } from "obsidian";
import { isSupportedStudyFile } from "../notebook/notebookParser";
import type { PluginSettings, ProjectScope } from "../types/models";
import {
  basenamePosix,
  dirnamePosix,
  joinPosix,
  normalizeVaultPath,
} from "../utils/paths";

/**
 * Returns true if a vault path belongs to BlockMind's sidecar store, Obsidian internals,
 * or user-ignored folders, and must NEVER leak into project memory or retrieval.
 */
export function isExcludedProjectPath(
  path: string,
  settings: PluginSettings
): boolean {
  const norm = normalizeVaultPath(path);
  if (!norm) return true;

  const threadRoot = normalizeVaultPath(settings.threadFolder) || "_ai_threads";
  if (norm === threadRoot || norm.startsWith(`${threadRoot}/`)) {
    return true;
  }

  if (norm === ".obsidian" || norm.startsWith(".obsidian/")) {
    return true;
  }

  const segments = norm.split("/");
  if (segments.includes(".ipynb_checkpoints")) {
    return true;
  }

  for (const rawIgnored of settings.ignoredFolders) {
    const ignored = normalizeVaultPath(rawIgnored);
    if (!ignored) continue;
    if (!ignored.includes("/")) {
      if (segments.includes(ignored)) return true;
    } else if (norm === ignored || norm.startsWith(`${ignored}/`)) {
      return true;
    }
  }

  return false;
}

/**
 * Checks whether a path is the controllable project memory file (e.g. `_ai_memory.md`).
 */
export function isProjectMemoryFilePath(
  path: string,
  settings: PluginSettings
): boolean {
  const memName = normalizeVaultPath(settings.memoryFileName) || "_ai_memory.md";
  return basenamePosix(path) === memName;
}

/**
 * Resolves which project scope a note path belongs to under current settings.
 */
export function resolveProjectForPath(
  path: string,
  settings: PluginSettings
): ProjectScope {
  const norm = normalizeVaultPath(path);

  if (settings.projectScopeMode === "whole-vault") {
    return { id: "vault", name: "整个知识库 (Vault)", rootPrefix: "" };
  }

  if (settings.projectScopeMode === "top-level-folders") {
    const slashIdx = norm.indexOf("/");
    if (slashIdx <= 0) {
      return { id: "_root", name: "根目录笔记", rootPrefix: "" };
    }
    const top = norm.slice(0, slashIdx);
    return { id: top, name: top, rootPrefix: top };
  }

  // custom-folders: match longest configured folder prefix first
  const sortedFolders = settings.customProjectFolders
    .map((f) => normalizeVaultPath(f))
    .filter((f) => f.length > 0)
    .sort((a, b) => b.length - a.length);

  for (const folder of sortedFolders) {
    if (norm === folder || norm.startsWith(`${folder}/`)) {
      return {
        id: folder,
        name: basenamePosix(folder) || folder,
        rootPrefix: folder,
      };
    }
  }

  return { id: "vault-default", name: "默认项目", rootPrefix: "" };
}

/**
 * Checks if a file path belongs to the given ProjectScope.
 */
export function isPathInProject(
  path: string,
  project: ProjectScope,
  settings: PluginSettings
): boolean {
  if (isExcludedProjectPath(path, settings)) return false;
  const norm = normalizeVaultPath(path);

  if (settings.projectScopeMode === "whole-vault") {
    return true;
  }

  if (settings.projectScopeMode === "top-level-folders") {
    if (project.id === "_root") {
      return !norm.includes("/");
    }
    return (
      norm === project.rootPrefix || norm.startsWith(`${project.rootPrefix}/`)
    );
  }

  // Nested custom folders resolve by longest-prefix match via resolveProjectForPath
  return resolveProjectForPath(norm, settings).id === project.id;
}

/**
 * Lists all indexable study files (`.md` and `.ipynb`) inside a project,
 * deterministically sorted by path, strictly excluding `_ai_threads/` and `_ai_memory.md`.
 */
export function getProjectMarkdownFiles(
  app: App,
  project: ProjectScope,
  settings: PluginSettings
): TFile[] {
  return app.vault
    .getFiles()
    .filter(
      (file) =>
        isSupportedStudyFile(file) &&
        isPathInProject(file.path, project, settings) &&
        !isProjectMemoryFilePath(file.path, settings)
    )
    .sort((a, b) => a.path.localeCompare(b.path));
}

export const getProjectStudyFiles = getProjectMarkdownFiles;

/**
 * Resolves the controllable project memory file path (e.g. `_ai_memory.md`).
 */
export function getProjectMemoryFilePath(
  project: ProjectScope,
  settings: PluginSettings
): string {
  const memName = normalizeVaultPath(settings.memoryFileName) || "_ai_memory.md";
  return project.rootPrefix ? joinPosix(project.rootPrefix, memName) : memName;
}

/**
 * Reads the project's controllable `_ai_memory.md` file if present.
 */
export async function readProjectMemoryFile(
  app: App,
  project: ProjectScope,
  settings: PluginSettings
): Promise<string | null> {
  const memPath = getProjectMemoryFilePath(project, settings);
  const file = app.vault.getAbstractFileByPath(memPath);
  if (file instanceof TFile) {
    const content = await app.vault.cachedRead(file);
    return content.trim() ? content : null;
  }
  return null;
}

/**
 * Appends a bullet point to the project's `_ai_memory.md` file, creating it if needed.
 */
export async function appendProjectMemoryEntry(
  app: App,
  project: ProjectScope,
  settings: PluginSettings,
  entry: string
): Promise<string> {
  const memPath = getProjectMemoryFilePath(project, settings);
  const cleanEntry = entry.trim().replace(/^[-*+]\s+/, "");
  const bullet = `- ${cleanEntry}`;

  const existing = app.vault.getAbstractFileByPath(memPath);
  if (existing instanceof TFile) {
    await app.vault.process(existing, (raw) => {
      const base = raw.trimEnd();
      return base ? `${base}\n${bullet}\n` : `${bullet}\n`;
    });
    return memPath;
  }

  const folder = dirnamePosix(memPath);
  if (folder) {
    const parts = folder.split("/").filter(Boolean);
    let cur = "";
    for (const part of parts) {
      cur = cur ? `${cur}/${part}` : part;
      if (!app.vault.getAbstractFileByPath(cur)) {
        try {
          await app.vault.createFolder(cur);
        } catch {
          // Concurrent creation is harmless
        }
      }
    }
  }
  const initialContent = [
    `# ${project.name} — 项目记忆 (_ai_memory)`,
    "",
    "> 本文件由你完全掌控，会作为固定前缀注入该项目的每次 AI 对话（并参与阶段前缀缓存）。",
    "> 可在此补充术语缩写、项目背景、架构约束或个人学习偏好。",
    "",
    "## 核心术语与沉淀",
    bullet,
    "",
  ].join("\n");
  await app.vault.create(memPath, initialContent);
  return memPath;
}

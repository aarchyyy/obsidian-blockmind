import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { KNOWLEDGE_SUBFOLDER } from "../knowledge/cardFormat";
import {
  PROJECT_PROFILE_FILENAME,
  resolveLayeredProfile,
} from "../knowledge/profileSchema";
import type {
  ProjectLearningProfile,
  ProjectScopeMode,
  ProviderConfig,
  StorageScopeMode,
} from "../types/models";
import { normalizeVaultPath, sanitizeFileSegment } from "../utils/paths";
import { SqliteKnowledgeStore } from "./sqliteStore";
import { readRawProfileFromDisk, syncFromVault } from "./vaultSync";

export interface GlobalBlockMindConfig {
  vaultPath: string;
  threadFolder: string;
  memoryFileName: string;
  defaultStorageMode: StorageScopeMode;
  globalProfile: Partial<ProjectLearningProfile>;
}

export interface ObsidianVaultPluginMeta {
  threadFolder?: string;
  memoryFileName?: string;
  projectScopeMode?: ProjectScopeMode;
  customProjectFolders?: string[];
  embeddingProvider?: ProviderConfig;
  embeddingModel?: string;
}

export interface ResolvedWorkspaceScope {
  mode: "fixed" | "global" | "local";
  vaultDir: string;
  dbPath: string;
  threadFolder: string;
  memoryFileName: string;
  projectId: string;
  workspaceDir?: string;
  profile: ProjectLearningProfile;
  globalProfile: Partial<ProjectLearningProfile>;
  projectProfile: Partial<ProjectLearningProfile> | null;
  projectProfilePath: string | null;
  memoryMarkdown: string | null;
  isObsidianVault: boolean;
  projectScopeMode?: ProjectScopeMode;
  customProjectFolders?: string[];
}

export function expandHomePath(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (!trimmed) return trimmed;
  if (trimmed === "~") return os.homedir();
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return path.join(os.homedir(), trimmed.slice(2));
  }
  return trimmed;
}

export function getBlockMindHome(overrideHome?: string): string {
  const raw =
    overrideHome?.trim() ||
    process.env.BLOCKMIND_HOME?.trim() ||
    path.join(os.homedir(), ".blockmind");
  return path.resolve(expandHomePath(raw));
}

export function getGlobalConfigPath(homeDir?: string): string {
  return path.join(getBlockMindHome(homeDir), "config.json");
}

export function createDefaultGlobalConfig(homeDir?: string): GlobalBlockMindConfig {
  const home = getBlockMindHome(homeDir);
  return {
    vaultPath: path.join(home, "vault"),
    threadFolder: "_ai_threads",
    memoryFileName: "_ai_memory.md",
    defaultStorageMode: "global",
    globalProfile: {
      preset: "general",
      autoBridge: true,
      autoSuggestDistill: true,
    },
  };
}

export function loadGlobalConfig(homeDir?: string): GlobalBlockMindConfig {
  const home = getBlockMindHome(homeDir);
  const fallback = createDefaultGlobalConfig(home);
  const configPath = getGlobalConfigPath(home);
  if (!fs.existsSync(configPath)) {
    return fallback;
  }
  try {
    const raw = JSON.parse(fs.readFileSync(configPath, "utf8")) as Partial<GlobalBlockMindConfig>;
    const vaultPath =
      typeof raw.vaultPath === "string" && raw.vaultPath.trim()
        ? path.resolve(expandHomePath(raw.vaultPath))
        : fallback.vaultPath;
    return {
      vaultPath,
      threadFolder:
        typeof raw.threadFolder === "string" && raw.threadFolder.trim()
          ? raw.threadFolder.trim()
          : fallback.threadFolder,
      memoryFileName:
        typeof raw.memoryFileName === "string" && raw.memoryFileName.trim()
          ? raw.memoryFileName.trim()
          : fallback.memoryFileName,
      defaultStorageMode:
        raw.defaultStorageMode === "local" ? "local" : "global",
      globalProfile:
        raw.globalProfile && typeof raw.globalProfile === "object"
          ? raw.globalProfile
          : fallback.globalProfile,
    };
  } catch {
    return fallback;
  }
}

export function saveGlobalConfig(
  update: Partial<GlobalBlockMindConfig> & { replaceGlobalProfile?: boolean },
  homeDir?: string
): GlobalBlockMindConfig {
  const home = getBlockMindHome(homeDir);
  const current = loadGlobalConfig(home);
  const nextProfile: Partial<ProjectLearningProfile> = update.globalProfile
    ? update.replaceGlobalProfile
      ? { ...update.globalProfile }
      : { ...current.globalProfile, ...update.globalProfile }
    : current.globalProfile;

  // Strip keys explicitly cleared to undefined
  const cleanedProfile: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(nextProfile)) {
    if (v !== undefined) cleanedProfile[k] = v;
  }

  const next: GlobalBlockMindConfig = {
    vaultPath:
      typeof update.vaultPath === "string" && update.vaultPath.trim()
        ? path.resolve(expandHomePath(update.vaultPath))
        : current.vaultPath,
    threadFolder:
      typeof update.threadFolder === "string" && update.threadFolder.trim()
        ? update.threadFolder.trim()
        : current.threadFolder,
    memoryFileName:
      typeof update.memoryFileName === "string" && update.memoryFileName.trim()
        ? update.memoryFileName.trim()
        : current.memoryFileName,
    defaultStorageMode:
      update.defaultStorageMode === "local" ||
      update.defaultStorageMode === "global"
        ? update.defaultStorageMode
        : current.defaultStorageMode,
    globalProfile: cleanedProfile as Partial<ProjectLearningProfile>,
  };

  fs.mkdirSync(home, { recursive: true });
  const configPath = getGlobalConfigPath(home);
  const tmpPath = `${configPath}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(next, null, 2)}\n`, "utf8");
  fs.renameSync(tmpPath, configPath);
  return next;
}

export function readObsidianPluginData(vaultDir: string): ObsidianVaultPluginMeta {
  const candidates = [
    path.join(vaultDir, ".obsidian", "plugins", "obsidian-blockmind", "data.json"),
    path.join(vaultDir, ".obsidian", "plugins", "blockmind", "data.json"),
  ];
  for (const dataFile of candidates) {
    try {
      if (!fs.existsSync(dataFile)) continue;
      const raw = JSON.parse(fs.readFileSync(dataFile, "utf8")) as {
        threadFolder?: string;
        memoryFileName?: string;
        projectScopeMode?: ProjectScopeMode;
        customProjectFolders?: string[];
        providers?: ProviderConfig[];
        learningProfile?: {
          embedding?: { enabled?: boolean; providerId?: string; model?: string };
        };
      };
      const embCfg = raw.learningProfile?.embedding;
      let embProvider: ProviderConfig | undefined;
      if (embCfg?.enabled && embCfg.providerId && Array.isArray(raw.providers)) {
        embProvider = raw.providers.find((p) => p.id === embCfg.providerId);
      }
      return {
        threadFolder: raw.threadFolder?.trim() || undefined,
        memoryFileName: raw.memoryFileName?.trim() || undefined,
        projectScopeMode: raw.projectScopeMode,
        customProjectFolders: Array.isArray(raw.customProjectFolders)
          ? raw.customProjectFolders
          : undefined,
        embeddingProvider: embProvider,
        embeddingModel: embCfg?.enabled ? embCfg.model?.trim() : undefined,
      };
    } catch {
      // Ignore malformed plugin data.json
    }
  }
  return {};
}

export function isObsidianVaultDir(dirAbs: string): boolean {
  return fs.existsSync(path.join(dirAbs, ".obsidian"));
}

export function resolveDbPathForVault(
  vaultDir: string,
  options?: { isGlobalDefault?: boolean; homeDir?: string; explicitDbPath?: string }
): string {
  if (options?.explicitDbPath?.trim()) {
    return path.resolve(expandHomePath(options.explicitDbPath));
  }
  if (isObsidianVaultDir(vaultDir)) {
    return path.join(
      vaultDir,
      ".obsidian",
      "plugins",
      "obsidian-blockmind",
      "knowledge.sqlite"
    );
  }
  if (options?.isGlobalDefault) {
    return path.join(getBlockMindHome(options.homeDir), "knowledge.sqlite");
  }
  return path.join(vaultDir, ".blockmind", "knowledge.sqlite");
}

function hasObsidianBlockMindPlugin(dirAbs: string): boolean {
  return (
    fs.existsSync(
      path.join(dirAbs, ".obsidian", "plugins", "obsidian-blockmind", "data.json")
    ) ||
    fs.existsSync(
      path.join(dirAbs, ".obsidian", "plugins", "blockmind", "data.json")
    )
  );
}

function hasLocalKnowledgeFolder(dirAbs: string, threadFolder: string): boolean {
  const norm = normalizeVaultPath(threadFolder) || "_ai_threads";
  const knowledgeDir = path.join(dirAbs, ...norm.split("/"), KNOWLEDGE_SUBFOLDER);
  return fs.existsSync(knowledgeDir);
}

function readMemoryMarkdown(dirAbs: string, memoryFileName: string): string | null {
  const filePath = path.join(dirAbs, memoryFileName);
  if (!fs.existsSync(filePath)) return null;
  try {
    const raw = fs.readFileSync(filePath, "utf8").trim();
    return raw || null;
  } catch {
    return null;
  }
}

export function deriveProjectIdFromWorkspace(
  workspaceDir: string,
  projectProfile?: Partial<ProjectLearningProfile> | null
): string {
  if (projectProfile?.projectId?.trim()) {
    return sanitizeFileSegment(projectProfile.projectId.trim(), 48);
  }
  const base = path.basename(path.resolve(workspaceDir));
  return sanitizeFileSegment(base || "workspace", 48);
}

export function resolveWorkspaceScope(params: {
  workspacePath?: string;
  explicitProjectId?: string;
  fixedVaultDir?: string;
  fixedDbPath?: string;
  fixedThreadFolder?: string;
  fixedMemoryFileName?: string;
  homeDir?: string;
  globalConfig?: GlobalBlockMindConfig;
}): ResolvedWorkspaceScope {
  const globalCfg = params.globalConfig ?? loadGlobalConfig(params.homeDir);

  // Backward-compatible fixed-vault mode (used by `--vault` CLI flag & legacy tests)
  if (params.fixedVaultDir) {
    const vaultDir = path.resolve(expandHomePath(params.fixedVaultDir));
    const obsMeta = readObsidianPluginData(vaultDir);
    const threadFolder =
      params.fixedThreadFolder || obsMeta.threadFolder || globalCfg.threadFolder;
    const memoryFileName =
      params.fixedMemoryFileName ||
      obsMeta.memoryFileName ||
      globalCfg.memoryFileName;
    const isObs = isObsidianVaultDir(vaultDir);
    const dbPath = resolveDbPathForVault(vaultDir, {
      explicitDbPath: params.fixedDbPath,
      homeDir: params.homeDir,
    });

    const projectId = params.explicitProjectId?.trim() || "vault";
    const workspaceDir = params.workspacePath?.trim()
      ? path.resolve(expandHomePath(params.workspacePath))
      : undefined;

    const projectRoot =
      workspaceDir && fs.existsSync(workspaceDir)
        ? workspaceDir
        : projectId !== "vault" &&
            projectId !== "_root" &&
            projectId !== "vault-default" &&
            projectId !== "*" &&
            fs.existsSync(path.join(vaultDir, ...projectId.split("/")))
          ? path.join(vaultDir, ...projectId.split("/"))
          : vaultDir;

    const rawProject =
      readRawProfileFromDisk(projectRoot) ??
      (projectRoot !== vaultDir ? readRawProfileFromDisk(vaultDir) : null);
    const profilePath = rawProject
      ? path.join(
          readRawProfileFromDisk(projectRoot) ? projectRoot : vaultDir,
          PROJECT_PROFILE_FILENAME
        )
      : null;
    const memoryMarkdown =
      readMemoryMarkdown(projectRoot, memoryFileName) ??
      (projectRoot !== vaultDir
        ? readMemoryMarkdown(vaultDir, memoryFileName)
        : null);

    return {
      mode: "fixed",
      vaultDir,
      dbPath,
      threadFolder,
      memoryFileName,
      projectId,
      workspaceDir,
      profile: resolveLayeredProfile(globalCfg.globalProfile, rawProject),
      globalProfile: globalCfg.globalProfile,
      projectProfile: rawProject,
      projectProfilePath: profilePath,
      memoryMarkdown,
      isObsidianVault: isObs,
      projectScopeMode: obsMeta.projectScopeMode,
      customProjectFolders: obsMeta.customProjectFolders,
    };
  }

  // Dual-scope dynamic resolution (Antigravity / Codex default)
  const workspaceDir = params.workspacePath?.trim()
    ? path.resolve(expandHomePath(params.workspacePath))
    : undefined;
  const workspaceExists = Boolean(workspaceDir && fs.existsSync(workspaceDir));
  const rawProject =
    workspaceExists && workspaceDir ? readRawProfileFromDisk(workspaceDir) : null;
  const projectProfilePath =
    rawProject && workspaceDir
      ? path.join(workspaceDir, PROJECT_PROFILE_FILENAME)
      : null;

  const workspaceObsMeta =
    workspaceExists && workspaceDir ? readObsidianPluginData(workspaceDir) : {};
  const candidateThreadFolder =
    workspaceObsMeta.threadFolder || globalCfg.threadFolder;

  const shouldUseLocal =
    workspaceExists &&
    workspaceDir &&
    (rawProject?.storage === "local" ||
      (rawProject?.storage !== "global" &&
        (hasLocalKnowledgeFolder(workspaceDir, candidateThreadFolder) ||
          hasObsidianBlockMindPlugin(workspaceDir) ||
          globalCfg.defaultStorageMode === "local")));

  if (shouldUseLocal && workspaceDir) {
    const threadFolder =
      workspaceObsMeta.threadFolder || globalCfg.threadFolder;
    const memoryFileName =
      workspaceObsMeta.memoryFileName || globalCfg.memoryFileName;
    const isObs = isObsidianVaultDir(workspaceDir);
    const dbPath = resolveDbPathForVault(workspaceDir, {
      homeDir: params.homeDir,
    });
    const projectId =
      params.explicitProjectId?.trim() ||
      rawProject?.projectId?.trim() ||
      (isObs ? "vault" : deriveProjectIdFromWorkspace(workspaceDir, rawProject));

    return {
      mode: "local",
      vaultDir: workspaceDir,
      dbPath,
      threadFolder,
      memoryFileName,
      projectId,
      workspaceDir,
      profile: resolveLayeredProfile(globalCfg.globalProfile, rawProject),
      globalProfile: globalCfg.globalProfile,
      projectProfile: rawProject,
      projectProfilePath,
      memoryMarkdown: readMemoryMarkdown(workspaceDir, memoryFileName),
      isObsidianVault: isObs,
      projectScopeMode: workspaceObsMeta.projectScopeMode,
      customProjectFolders: workspaceObsMeta.customProjectFolders,
    };
  }

  // Global personal knowledge hub (default — zero git pollution in code repos)
  const vaultDir = path.resolve(expandHomePath(globalCfg.vaultPath));
  const globalObsMeta = readObsidianPluginData(vaultDir);
  const threadFolder = globalObsMeta.threadFolder || globalCfg.threadFolder;
  const memoryFileName =
    globalObsMeta.memoryFileName || globalCfg.memoryFileName;
  const isObs = isObsidianVaultDir(vaultDir);
  const dbPath = resolveDbPathForVault(vaultDir, {
    isGlobalDefault: !isObs,
    homeDir: params.homeDir,
  });

  const projectId =
    params.explicitProjectId?.trim() ||
    (workspaceDir
      ? deriveProjectIdFromWorkspace(workspaceDir, rawProject)
      : "vault");

  const memoryMarkdown =
    (workspaceExists && workspaceDir
      ? readMemoryMarkdown(workspaceDir, memoryFileName)
      : null) ?? readMemoryMarkdown(vaultDir, memoryFileName);

  return {
    mode: "global",
    vaultDir,
    dbPath,
    threadFolder,
    memoryFileName,
    projectId,
    workspaceDir,
    profile: resolveLayeredProfile(globalCfg.globalProfile, rawProject),
    globalProfile: globalCfg.globalProfile,
    projectProfile: rawProject,
    projectProfilePath,
    memoryMarkdown,
    isObsidianVault: isObs,
    projectScopeMode: globalObsMeta.projectScopeMode,
    customProjectFolders: globalObsMeta.customProjectFolders,
  };
}

interface StoreEntry {
  store: SqliteKnowledgeStore;
  syncedOnce: boolean;
  vaultDir: string;
  threadFolder: string;
}

/**
 * Caches SqliteKnowledgeStore instances across multiple workspaces/vaults in one MCP process.
 */
export class StoreRegistry {
  private entries = new Map<string, StoreEntry>();

  registerExisting(
    dbPath: string,
    vaultDir: string,
    threadFolder: string,
    store: SqliteKnowledgeStore
  ): void {
    const key = path.resolve(dbPath);
    this.entries.set(key, {
      store,
      syncedOnce: false,
      vaultDir: path.resolve(vaultDir),
      threadFolder,
    });
  }

  getStore(
    scope: Pick<ResolvedWorkspaceScope, "dbPath" | "vaultDir" | "threadFolder">,
    options?: { forceSync?: boolean; incrementalSync?: boolean }
  ): { store: SqliteKnowledgeStore; syncStats?: { scanned: number; upserted: number; removed: number } } {
    const key = path.resolve(scope.dbPath);
    const resolvedVault = path.resolve(scope.vaultDir);
    let entry = this.entries.get(key);
    let rootChanged = false;
    if (!entry) {
      fs.mkdirSync(resolvedVault, { recursive: true });
      fs.mkdirSync(path.dirname(key), { recursive: true });
      const store = new SqliteKnowledgeStore(key);
      entry = {
        store,
        syncedOnce: false,
        vaultDir: resolvedVault,
        threadFolder: scope.threadFolder,
      };
      this.entries.set(key, entry);
    } else if (
      entry.vaultDir !== resolvedVault ||
      entry.threadFolder !== scope.threadFolder
    ) {
      fs.mkdirSync(resolvedVault, { recursive: true });
      entry.vaultDir = resolvedVault;
      entry.threadFolder = scope.threadFolder;
      rootChanged = true;
    }

    const shouldSync =
      !entry.syncedOnce ||
      rootChanged ||
      Boolean(options?.forceSync) ||
      Boolean(options?.incrementalSync);

    if (shouldSync) {
      const stats = syncFromVault(
        resolvedVault,
        scope.threadFolder,
        entry.store,
        { force: Boolean(options?.forceSync) || rootChanged }
      );
      entry.syncedOnce = true;
      return { store: entry.store, syncStats: stats };
    }
    return { store: entry.store };
  }

  closeAll(): void {
    for (const entry of this.entries.values()) {
      try {
        entry.store.close();
      } catch {
        // Ignore close errors on shutdown
      }
    }
    this.entries.clear();
  }
}

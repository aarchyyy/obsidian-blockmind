import fs from "node:fs";
import path from "node:path";
import {
  KNOWLEDGE_SUBFOLDER,
  computeCardContentHash,
  parseKnowledgeCardFromMarkdown,
  serializeKnowledgeCardToMarkdown,
} from "../knowledge/cardFormat";
import {
  PROJECT_PROFILE_FILENAME,
  mergeLearningProfile,
  resolveLayeredProfile,
} from "../knowledge/profileSchema";
import {
  DEFAULT_LEARNING_PROFILE,
  KnowledgeCard,
  ProjectLearningProfile,
} from "../types/models";
import {
  joinPosix,
  normalizeVaultPath,
  sanitizeFileSegment,
} from "../utils/paths";
import { SqliteKnowledgeStore, VaultFileMeta } from "./sqliteStore";

export interface VaultSyncStats {
  scanned: number;
  upserted: number;
  removed: number;
}

function listMarkdownFilesRecursive(dirAbs: string): string[] {
  if (!fs.existsSync(dirAbs)) return [];
  const results: string[] = [];
  const entries = fs.readdirSync(dirAbs, { withFileTypes: true });
  for (const ent of entries) {
    const full = path.join(dirAbs, ent.name);
    if (ent.isDirectory()) {
      results.push(...listMarkdownFilesRecursive(full));
    } else if (ent.isFile() && ent.name.toLowerCase().endsWith(".md")) {
      results.push(full);
    }
  }
  return results;
}

function toPosixRelative(vaultDir: string, absPath: string): string {
  return path.relative(vaultDir, absPath).split(path.sep).join("/");
}

function assertContainedPath(vaultDir: string, targetAbs: string): string {
  const resolvedRoot = path.resolve(vaultDir);
  const resolvedTarget = path.resolve(targetAbs);
  const rel = path.relative(resolvedRoot, resolvedTarget);
  if (
    rel.startsWith("..") ||
    path.isAbsolute(rel)
  ) {
    throw new Error(`Path escapes vault root: ${targetAbs}`);
  }
  return resolvedTarget;
}

/**
 * Incrementally synchronizes `<vault>/<threadFolder>/_knowledge` Markdown cards into SQLite
 * using `mtimeMs` + `size` fast-path checks and batch transactions.
 */
export function syncFromVault(
  vaultDir: string,
  threadFolder: string,
  sqliteStore: SqliteKnowledgeStore,
  opts?: { force?: boolean }
): VaultSyncStats {
  const normThreadRoot = normalizeVaultPath(threadFolder) || "_ai_threads";
  const knowledgeAbsRoot = assertContainedPath(
    vaultDir,
    path.join(vaultDir, ...normThreadRoot.split("/"), KNOWLEDGE_SUBFOLDER)
  );

  const existingFiles = sqliteStore.getFileStateMap();
  const seenCardIds = new Set<string>();
  const pendingUpserts: Array<{ card: KnowledgeCard; fileMeta: VaultFileMeta }> =
    [];

  const mdFiles = listMarkdownFilesRecursive(knowledgeAbsRoot);
  for (const absPath of mdFiles) {
    const relPath = toPosixRelative(vaultDir, absPath);

    let stat: fs.Stats;
    try {
      stat = fs.statSync(absPath);
    } catch {
      continue;
    }

    const prev = existingFiles.get(relPath);
    if (
      !opts?.force &&
      prev &&
      Math.abs(prev.mtimeMs - stat.mtimeMs) < 1 &&
      prev.size === stat.size
    ) {
      seenCardIds.add(prev.cardId);
      continue;
    }

    try {
      const raw = fs.readFileSync(absPath, "utf8");
      const parsed = parseKnowledgeCardFromMarkdown(raw);
      if (parsed && parsed.cardId) {
        seenCardIds.add(parsed.cardId);
        pendingUpserts.push({
          card: parsed,
          fileMeta: {
            filePath: relPath,
            mtimeMs: stat.mtimeMs,
            size: stat.size,
          },
        });
      }
    } catch {
      // Skip malformed external files gracefully
    }
  }

  const toDelete: string[] = [];
  for (const [, state] of existingFiles.entries()) {
    if (!seenCardIds.has(state.cardId)) {
      toDelete.push(state.cardId);
    }
  }

  if (pendingUpserts.length > 0 || toDelete.length > 0) {
    sqliteStore.runInTransaction(() => {
      if (pendingUpserts.length > 0) {
        sqliteStore.upsertCardBatch(pendingUpserts);
      }
      if (toDelete.length > 0) {
        sqliteStore.deleteCardsBatch(toDelete);
      }
    });
  }

  return {
    scanned: mdFiles.length,
    upserted: pendingUpserts.length,
    removed: toDelete.length,
  };
}

/**
 * Atomically writes a KnowledgeCard to Vault Markdown storage so Obsidian Desktop/Mobile
 * stays synchronized with SQLite MCP mutations.
 */
export function writeCardToVault(
  vaultDir: string,
  threadFolder: string,
  card: KnowledgeCard
): VaultFileMeta {
  card.contentHash = computeCardContentHash(card);
  const normThreadRoot = normalizeVaultPath(threadFolder) || "_ai_threads";
  const projectSlug = sanitizeFileSegment(card.projectId || "vault", 36);
  const cardSeg = sanitizeFileSegment(card.cardId, 48);
  const relPath = joinPosix(
    normThreadRoot,
    KNOWLEDGE_SUBFOLDER,
    projectSlug,
    `${cardSeg}.md`
  );
  const absPath = assertContainedPath(
    vaultDir,
    path.join(vaultDir, ...relPath.split("/"))
  );
  fs.mkdirSync(path.dirname(absPath), { recursive: true });

  const markdown = serializeKnowledgeCardToMarkdown(card);
  const tmpPath = `${absPath}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmpPath, markdown, "utf8");
  fs.renameSync(tmpPath, absPath);

  const stat = fs.statSync(absPath);
  return {
    filePath: relPath,
    mtimeMs: stat.mtimeMs,
    size: stat.size,
  };
}

/**
 * Deletes a KnowledgeCard Markdown file from Vault storage if it exists.
 */
export function deleteCardFromVault(
  vaultDir: string,
  threadFolder: string,
  card: Pick<KnowledgeCard, "projectId" | "cardId">
): boolean {
  const normThreadRoot = normalizeVaultPath(threadFolder) || "_ai_threads";
  const projectSlug = sanitizeFileSegment(card.projectId || "vault", 36);
  const cardSeg = sanitizeFileSegment(card.cardId, 48);
  const relPath = joinPosix(
    normThreadRoot,
    KNOWLEDGE_SUBFOLDER,
    projectSlug,
    `${cardSeg}.md`
  );
  const absPath = assertContainedPath(
    vaultDir,
    path.join(vaultDir, ...relPath.split("/"))
  );
  if (!fs.existsSync(absPath)) return false;
  fs.unlinkSync(absPath);
  return true;
}

/**
 * Reads a raw partial `.blockmind.json` override from a directory without baking defaults.
 */
export function readRawProfileFromDisk(
  dirAbs: string
): Partial<ProjectLearningProfile> | null {
  const pFile = path.join(path.resolve(dirAbs), PROJECT_PROFILE_FILENAME);
  if (!fs.existsSync(pFile)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(pFile, "utf8"));
    return parsed && typeof parsed === "object"
      ? (parsed as Partial<ProjectLearningProfile>)
      : null;
  } catch {
    return null;
  }
}

/**
 * Atomically writes a project `.blockmind.json` override file to disk.
 */
export function writeProjectProfileToDisk(
  targetRootDir: string,
  partialProfile: Partial<ProjectLearningProfile>
): string {
  const resolvedRoot = path.resolve(targetRootDir);
  fs.mkdirSync(resolvedRoot, { recursive: true });
  const targetFile = path.join(resolvedRoot, PROJECT_PROFILE_FILENAME);
  const cleaned: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(partialProfile)) {
    if (v !== undefined) cleaned[k] = v;
  }
  const tmpPath = `${targetFile}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(cleaned, null, 2)}\n`, "utf8");
  fs.renameSync(tmpPath, targetFile);
  return targetFile;
}

/**
 * Reads `.blockmind.json` and `_ai_memory.md` directly from the Vault filesystem
 * so external Coding Agents inherit the same customization profile as Obsidian.
 */
export function readProjectContextFromDisk(
  vaultDir: string,
  projectId: string,
  memoryFileName = "_ai_memory.md",
  globalProfile?: Partial<ProjectLearningProfile> | null
): {
  profile: ProjectLearningProfile;
  memoryMarkdown: string | null;
  profilePath: string | null;
  rawProjectProfile: Partial<ProjectLearningProfile> | null;
} {
  const candidateRoots =
    projectId &&
    projectId !== "vault" &&
    projectId !== "_root" &&
    projectId !== "vault-default" &&
    projectId !== "*"
      ? [
          assertContainedPath(
            vaultDir,
            path.join(vaultDir, ...projectId.split("/"))
          ),
          path.resolve(vaultDir),
        ]
      : [path.resolve(vaultDir)];

  let rawProjectProfile: Partial<ProjectLearningProfile> | null = null;
  let profilePath: string | null = null;
  let memoryMarkdown: string | null = null;

  for (const root of candidateRoots) {
    const pFile = path.join(root, PROJECT_PROFILE_FILENAME);
    if (!profilePath && fs.existsSync(pFile)) {
      try {
        const raw = fs.readFileSync(pFile, "utf8");
        rawProjectProfile = JSON.parse(raw) as Partial<ProjectLearningProfile>;
        profilePath = toPosixRelative(vaultDir, pFile);
      } catch {
        // Ignore invalid override JSON
      }
    }

    const mFile = path.join(root, memoryFileName);
    if (memoryMarkdown === null && fs.existsSync(mFile)) {
      try {
        const rawMem = fs.readFileSync(mFile, "utf8").trim();
        if (rawMem) memoryMarkdown = rawMem;
      } catch {
        // Ignore read error
      }
    }
  }

  const profile = globalProfile
    ? resolveLayeredProfile(globalProfile, rawProjectProfile)
    : rawProjectProfile
      ? mergeLearningProfile(DEFAULT_LEARNING_PROFILE, rawProjectProfile)
      : { ...DEFAULT_LEARNING_PROFILE };

  return { profile, memoryMarkdown, profilePath, rawProjectProfile };
}

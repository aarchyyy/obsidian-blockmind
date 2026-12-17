import { App } from "obsidian";
import { joinPosix } from "../utils/paths";

export interface CachedSectionSummary {
  heading: string;
  startLine: number;
  endLine: number;
  hash: string;
  summary: string;
}

export interface CachedNoteSummary {
  hash: string;
  summary: string;
  keyTerms: string[];
  sections: CachedSectionSummary[];
  updatedAt: string;
}

export interface CachedFolderSummary {
  hash: string;
  summary: string;
  updatedAt: string;
}

export interface CachedProjectSummary {
  hash: string;
  overview: string;
  updatedAt: string;
}

export interface SummaryCacheData {
  version: 1;
  notes: Record<string, CachedNoteSummary>;
  folders: Record<string, CachedFolderSummary>;
  projects: Record<string, CachedProjectSummary>;
}

function emptyCache(): SummaryCacheData {
  return {
    version: 1,
    notes: {},
    folders: {},
    projects: {},
  };
}

/**
 * Deterministic zero-cost extractive preview used when `summaryPolicy === 'manual'`
 * or when no summary model is configured.
 */
export function extractFallbackPreview(
  content: string,
  maxChars = 320
): string {
  const lines = content.split(/\r?\n/);
  let i = 0;
  if (lines[0]?.trim() === "---") {
    for (let j = 1; j < lines.length; j++) {
      if (lines[j].trim() === "---" || lines[j].trim() === "...") {
        i = j + 1;
        break;
      }
    }
  }

  const collected: string[] = [];
  let charTotal = 0;
  for (; i < lines.length && charTotal < maxChars; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;
    // Strip trailing block IDs from fallback preview
    const cleaned = trimmed.replace(/\s*\^ai-[a-z0-9]{6,12}\s*$/, "");
    if (!cleaned) continue;
    collected.push(cleaned);
    charTotal += cleaned.length + 1;
  }

  const joined = collected.join(" ");
  return joined.length > maxChars ? joined.slice(0, maxChars) + "..." : joined;
}

/**
 * Persists hierarchical SHA-256-keyed summaries inside the plugin directory
 * via Obsidian's cross-platform Vault adapter (never polluting user notes).
 */
export class SummaryCacheStore {
  private data: SummaryCacheData = emptyCache();
  private dirty = false;
  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  private flushPromise: Promise<void> | null = null;

  constructor(
    private app: App,
    private pluginDir: string
  ) {}

  private get cacheFilePath(): string {
    return joinPosix(this.pluginDir, "summary-cache.json");
  }

  async load(): Promise<void> {
    try {
      const exists = await this.app.vault.adapter.exists(this.cacheFilePath);
      if (!exists) {
        this.data = emptyCache();
        return;
      }
      const raw = await this.app.vault.adapter.read(this.cacheFilePath);
      const parsed = JSON.parse(raw) as Partial<SummaryCacheData>;
      if (parsed && parsed.version === 1) {
        this.data = {
          version: 1,
          notes: parsed.notes ?? {},
          folders: parsed.folders ?? {},
          projects: parsed.projects ?? {},
        };
      }
    } catch (err) {
      console.warn("[BlockMind] Failed to read summary cache, resetting:", err);
      this.data = emptyCache();
    }
  }

  getNote(path: string): CachedNoteSummary | undefined {
    return this.data.notes[path];
  }

  setNote(path: string, entry: CachedNoteSummary): void {
    this.data.notes[path] = entry;
    this.scheduleSave();
  }

  deleteNote(path: string): void {
    if (this.data.notes[path]) {
      delete this.data.notes[path];
      this.data.projects = {};
      this.scheduleSave();
    }
  }

  renameNote(oldPath: string, newPath: string): void {
    if (oldPath === newPath) return;
    const entry = this.data.notes[oldPath];
    if (entry) {
      this.data.notes[newPath] = entry;
      delete this.data.notes[oldPath];
      this.data.projects = {};
      this.scheduleSave();
    }
  }

  invalidateProject(projectId: string): void {
    if (this.data.projects[projectId]) {
      delete this.data.projects[projectId];
      this.scheduleSave();
    }
  }

  getFolder(folderKey: string): CachedFolderSummary | undefined {
    return this.data.folders[folderKey];
  }

  setFolder(folderKey: string, entry: CachedFolderSummary): void {
    this.data.folders[folderKey] = entry;
    this.scheduleSave();
  }

  getProject(projectId: string): CachedProjectSummary | undefined {
    return this.data.projects[projectId];
  }

  setProject(projectId: string, entry: CachedProjectSummary): void {
    this.data.projects[projectId] = entry;
    this.scheduleSave();
  }

  getStats(): { noteCount: number; folderCount: number; projectCount: number } {
    return {
      noteCount: Object.keys(this.data.notes).length,
      folderCount: Object.keys(this.data.folders).length,
      projectCount: Object.keys(this.data.projects).length,
    };
  }

  async clearAll(): Promise<void> {
    this.data = emptyCache();
    this.dirty = false;
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    try {
      if (await this.app.vault.adapter.exists(this.cacheFilePath)) {
        await this.app.vault.adapter.write(
          this.cacheFilePath,
          JSON.stringify(this.data)
        );
      }
    } catch {
      // Ignore adapter errors on clear
    }
  }

  private scheduleSave(): void {
    this.dirty = true;
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      void this.flush();
    }, 800);
  }

  async flush(): Promise<void> {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    if (this.flushPromise) {
      await this.flushPromise;
    }
    while (this.dirty) {
      this.dirty = false;
      const run = (async () => {
        try {
          await this.app.vault.adapter.mkdir(this.pluginDir);
        } catch {
          // Directory likely already exists
        }
        try {
          await this.app.vault.adapter.write(
            this.cacheFilePath,
            JSON.stringify(this.data, null, 2)
          );
        } catch (err) {
          console.warn("[BlockMind] Failed to persist summary cache:", err);
        }
      })();
      this.flushPromise = run;
      try {
        await run;
      } finally {
        if (this.flushPromise === run) {
          this.flushPromise = null;
        }
      }
    }
  }
}

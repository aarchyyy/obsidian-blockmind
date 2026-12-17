import { App, TFile, TFolder } from "obsidian";
import type {
  KnowledgeCard,
  MasteryStatus,
  PluginSettings,
  RecalledKnowledgeCard,
} from "../types/models";
import {
  dirnamePosix,
  joinPosix,
  normalizeVaultPath,
  sanitizeFileSegment,
} from "../utils/paths";
import {
  KNOWLEDGE_SUBFOLDER,
  computeCardContentHash,
  parseKnowledgeCardFromMarkdown,
  serializeKnowledgeCardToMarkdown,
} from "./cardFormat";
import { base64ToFloat32, float32ToBase64 } from "./embeddingClient";
import {
  ConceptChainResult,
  HybridSearchParams,
  KnowledgeHybridRetriever,
  traceConceptChain,
} from "./hybridRetriever";

interface VectorCacheEntry {
  modelKey: string;
  contentHash: string;
  vectorB64: string;
}

interface VectorCacheFile {
  version: 1;
  entries: Record<string, VectorCacheEntry>;
}

/**
 * Manages canonical Markdown KnowledgeCards under `<threadFolder>/_knowledge/`
 * together with an incremental hybrid retriever and cached Float32 vector store.
 */
export class KnowledgeStore {
  private cardsById = new Map<string, KnowledgeCard>();
  private cardIdByThreadId = new Map<string, string>();
  private filePathByCardId = new Map<string, string>();
  private recentlyWrittenPaths = new Map<
    string,
    { ts: number; updatedAt: string }
  >();

  private retriever = new KnowledgeHybridRetriever();
  private vectorEntries: Record<string, VectorCacheEntry> = {};
  private vectorDirty = false;
  private vectorSaveTimer: ReturnType<typeof setTimeout> | null = null;
  private flushPromise: Promise<void> | null = null;
  private saveQueues = new Map<string, Promise<void>>();
  private changeListeners = new Set<(projectId?: string) => void>();

  constructor(
    private app: App,
    private getSettings: () => PluginSettings,
    private pluginDir: string
  ) {}

  onChange(cb: (projectId?: string) => void): () => void {
    this.changeListeners.add(cb);
    return () => {
      this.changeListeners.delete(cb);
    };
  }

  private emitChange(projectId?: string): void {
    for (const cb of this.changeListeners) {
      try {
        cb(projectId);
      } catch (err) {
        console.error("[BlockMind] KnowledgeStore listener error:", err);
      }
    }
  }

  private get vectorCachePath(): string {
    return joinPosix(this.pluginDir, "knowledge-vectors.json");
  }

  getKnowledgeRootPrefix(): string {
    const settings = this.getSettings();
    const threadRoot = normalizeVaultPath(settings.threadFolder) || "_ai_threads";
    return `${threadRoot}/${KNOWLEDGE_SUBFOLDER}`;
  }

  isKnowledgePath(path: string): boolean {
    const prefix = this.getKnowledgeRootPrefix();
    const norm = normalizeVaultPath(path);
    return norm === prefix || norm.startsWith(`${prefix}/`);
  }

  getCardPath(card: KnowledgeCard): string {
    const existing = this.filePathByCardId.get(card.cardId);
    if (existing) return existing;

    const root = this.getKnowledgeRootPrefix();
    const projectSlug = sanitizeFileSegment(card.projectId || "vault", 36);
    const cardSeg = sanitizeFileSegment(card.cardId, 48);
    return joinPosix(root, projectSlug, `${cardSeg}.md`);
  }

  private indexCard(card: KnowledgeCard, filePath: string): void {
    const prev = this.cardsById.get(card.cardId);
    if (prev?.threadId && prev.threadId !== card.threadId) {
      this.cardIdByThreadId.delete(prev.threadId);
    }
    this.cardsById.set(card.cardId, card);
    this.filePathByCardId.set(card.cardId, filePath);
    if (card.threadId) {
      this.cardIdByThreadId.set(card.threadId, card.cardId);
    }

    const vecEntry = this.vectorEntries[card.cardId];
    let vec: Float32Array | undefined;
    if (
      vecEntry &&
      vecEntry.contentHash === card.contentHash &&
      vecEntry.vectorB64
    ) {
      const embCfg = this.getSettings().learningProfile.embedding;
      const expectedModelKey =
        embCfg?.enabled && embCfg.providerId && embCfg.model
          ? `${embCfg.providerId}::${embCfg.model}`
          : "";
      if (!expectedModelKey || vecEntry.modelKey === expectedModelKey) {
        try {
          vec = base64ToFloat32(vecEntry.vectorB64);
        } catch {
          vec = undefined;
        }
      }
    }
    this.retriever.upsertCard(card, vec);
  }

  private removeFromIndex(cardId: string): string | undefined {
    const prev = this.cardsById.get(cardId);
    if (prev?.threadId) {
      this.cardIdByThreadId.delete(prev.threadId);
    }
    this.cardsById.delete(cardId);
    this.filePathByCardId.delete(cardId);
    this.retriever.removeCard(cardId);
    return prev?.projectId;
  }

  async loadVectors(): Promise<void> {
    try {
      const exists = await this.app.vault.adapter.exists(this.vectorCachePath);
      if (!exists) {
        this.vectorEntries = {};
        return;
      }
      const raw = await this.app.vault.adapter.read(this.vectorCachePath);
      const parsed = JSON.parse(raw) as Partial<VectorCacheFile>;
      if (parsed && parsed.version === 1 && parsed.entries) {
        this.vectorEntries = parsed.entries;
      } else {
        this.vectorEntries = {};
      }
    } catch {
      this.vectorEntries = {};
    }
  }

  private scheduleVectorSave(): void {
    this.vectorDirty = true;
    if (this.vectorSaveTimer) return;
    this.vectorSaveTimer = setTimeout(() => {
      this.vectorSaveTimer = null;
      void this.flush();
    }, 900);
  }

  async flush(): Promise<void> {
    if (this.vectorSaveTimer) {
      clearTimeout(this.vectorSaveTimer);
      this.vectorSaveTimer = null;
    }
    if (this.flushPromise) {
      await this.flushPromise;
    }
    while (this.vectorDirty) {
      this.vectorDirty = false;
      const run = (async () => {
        try {
          await this.app.vault.adapter.mkdir(this.pluginDir);
        } catch {
          // Directory likely already exists
        }
        try {
          const payload: VectorCacheFile = {
            version: 1,
            entries: this.vectorEntries,
          };
          await this.app.vault.adapter.write(
            this.vectorCachePath,
            JSON.stringify(payload)
          );
        } catch (err) {
          console.warn("[BlockMind] Failed to persist knowledge vectors:", err);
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

  async loadAll(): Promise<void> {
    await this.loadVectors();
    this.cardsById.clear();
    this.cardIdByThreadId.clear();
    this.filePathByCardId.clear();
    this.retriever.clear();

    const knowledgePrefix = `${this.getKnowledgeRootPrefix()}/`;
    const files = this.app.vault.getMarkdownFiles();

    for (const file of files) {
      if (!file.path.startsWith(knowledgePrefix)) continue;
      try {
        const raw = await this.app.vault.cachedRead(file);
        const parsed = parseKnowledgeCardFromMarkdown(raw);
        if (parsed && parsed.cardId) {
          this.indexCard(parsed, file.path);
        }
      } catch (err) {
        console.warn("[BlockMind] Failed to parse knowledge card:", file.path, err);
      }
    }

    // Prune orphaned/stale vector entries for deleted or modified cards
    let prunedVectors = false;
    for (const cid of Object.keys(this.vectorEntries)) {
      const card = this.cardsById.get(cid);
      if (!card || this.vectorEntries[cid].contentHash !== card.contentHash) {
        delete this.vectorEntries[cid];
        prunedVectors = true;
      }
    }
    if (prunedVectors) {
      this.scheduleVectorSave();
    }
  }

  private async ensureFolderExists(folderPath: string): Promise<void> {
    const norm = normalizeVaultPath(folderPath);
    if (!norm) return;
    const parts = norm.split("/");
    let current = "";
    for (const part of parts) {
      current = current ? `${current}/${part}` : part;
      const existing = this.app.vault.getAbstractFileByPath(current);
      if (!existing) {
        try {
          await this.app.vault.createFolder(current);
        } catch {
          // Concurrent creation
        }
      } else if (!(existing instanceof TFolder)) {
        throw new Error(`Path exists and is not a folder: ${current}`);
      }
    }
  }

  async saveCard(card: KnowledgeCard): Promise<void> {
    const prevQueue = this.saveQueues.get(card.cardId) ?? Promise.resolve();
    const run = prevQueue
      .catch(() => {})
      .then(async () => {
        card.contentHash = computeCardContentHash(card);
        card.updatedAt = new Date().toISOString();
        const targetPath = this.getCardPath(card);
        await this.ensureFolderExists(dirnamePosix(targetPath));

        this.recentlyWrittenPaths.set(targetPath, {
          ts: Date.now(),
          updatedAt: card.updatedAt,
        });

        const content = serializeKnowledgeCardToMarkdown(card);
        const existing = this.app.vault.getAbstractFileByPath(targetPath);
        if (existing instanceof TFile) {
          await this.app.vault.modify(existing, content);
        } else {
          await this.app.vault.create(targetPath, content);
        }

        this.indexCard(card, targetPath);
        this.emitChange(card.projectId);
      });
    this.saveQueues.set(card.cardId, run);
    try {
      await run;
    } finally {
      if (this.saveQueues.get(card.cardId) === run) {
        this.saveQueues.delete(card.cardId);
      }
    }
  }

  async deleteCard(cardId: string): Promise<void> {
    const path = this.filePathByCardId.get(cardId);
    const projectId = this.removeFromIndex(cardId);
    if (this.vectorEntries[cardId]) {
      delete this.vectorEntries[cardId];
      this.scheduleVectorSave();
    }
    if (path) {
      this.recentlyWrittenPaths.set(path, {
        ts: Date.now(),
        updatedAt: "__deleted__",
      });
      const file = this.app.vault.getAbstractFileByPath(path);
      if (file instanceof TFile) {
        await this.app.vault.delete(file);
      }
    }
    this.emitChange(projectId);
  }

  setVector(
    cardId: string,
    modelKey: string,
    contentHash: string,
    vector: Float32Array
  ): void {
    if (!this.cardsById.has(cardId)) return;
    this.vectorEntries[cardId] = {
      modelKey,
      contentHash,
      vectorB64: float32ToBase64(vector),
    };
    this.retriever.setVector(cardId, vector);
    this.scheduleVectorSave();
  }

  getVectorEntry(cardId: string): VectorCacheEntry | undefined {
    return this.vectorEntries[cardId];
  }

  getCard(cardId: string): KnowledgeCard | undefined {
    return this.cardsById.get(cardId);
  }

  getCardByThreadId(threadId: string): KnowledgeCard | undefined {
    const cid = this.cardIdByThreadId.get(threadId);
    return cid ? this.cardsById.get(cid) : undefined;
  }

  getCardsForProject(projectId: string): KnowledgeCard[] {
    const out: KnowledgeCard[] = [];
    for (const c of this.cardsById.values()) {
      if (c.projectId === projectId) out.push(c);
    }
    return out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  getAllCards(): KnowledgeCard[] {
    return Array.from(this.cardsById.values()).sort((a, b) =>
      b.updatedAt.localeCompare(a.updatedAt)
    );
  }

  searchHybrid(params: HybridSearchParams): RecalledKnowledgeCard[] {
    return this.retriever.search(params);
  }

  traceChain(
    projectId: string,
    queryOrCardId: string,
    depth = 2
  ): ConceptChainResult {
    return traceConceptChain(
      this.getAllCards(),
      projectId,
      queryOrCardId,
      depth
    );
  }

  async syncMasteryForThread(
    threadId: string,
    mastery: MasteryStatus
  ): Promise<void> {
    const card = this.getCardByThreadId(threadId);
    if (!card || card.mastery === mastery) return;
    card.mastery = mastery;
    await this.saveCard(card);
  }

  async handleSourceRename(
    oldPath: string,
    newPath: string,
    nextProjectId?: string
  ): Promise<void> {
    const normOld = normalizeVaultPath(oldPath);
    const normNew = normalizeVaultPath(newPath);
    for (const card of Array.from(this.cardsById.values())) {
      if (card.sourcePath === normOld) {
        card.sourcePath = normNew;
        if (nextProjectId) card.projectId = nextProjectId;
        await this.saveCard(card);
      }
    }
  }

  async reloadCardFile(file: TFile): Promise<boolean> {
    if (!this.isKnowledgePath(file.path)) return false;
    try {
      const raw = await this.app.vault.cachedRead(file);
      const parsed = parseKnowledgeCardFromMarkdown(raw);
      if (parsed && parsed.cardId) {
        const recent = this.recentlyWrittenPaths.get(file.path);
        if (
          recent &&
          Date.now() - recent.ts < 1500 &&
          recent.updatedAt === parsed.updatedAt
        ) {
          this.recentlyWrittenPaths.delete(file.path);
          return false;
        }
        this.indexCard(parsed, file.path);
        this.emitChange(parsed.projectId);
        return true;
      }
    } catch {
      // Ignore transient states
    }
    return false;
  }

  async handleCardRename(oldPath: string, newPath: string): Promise<boolean> {
    const wasKnowledge = this.isKnowledgePath(oldPath);
    const nowKnowledge = this.isKnowledgePath(newPath);
    if (!wasKnowledge && !nowKnowledge) return false;

    for (const [cardId, fPath] of this.filePathByCardId.entries()) {
      if (fPath === oldPath) {
        if (!nowKnowledge) {
          const projectId = this.removeFromIndex(cardId);
          if (this.vectorEntries[cardId]) {
            delete this.vectorEntries[cardId];
            this.scheduleVectorSave();
          }
          this.emitChange(projectId);
        } else {
          this.filePathByCardId.set(cardId, newPath);
          const card = this.cardsById.get(cardId);
          this.emitChange(card?.projectId);
        }
        return true;
      }
    }

    if (nowKnowledge) {
      const file = this.app.vault.getAbstractFileByPath(newPath);
      if (file instanceof TFile) {
        return this.reloadCardFile(file);
      }
    }
    return wasKnowledge || nowKnowledge;
  }

  handleCardDelete(path: string): boolean {
    const recent = this.recentlyWrittenPaths.get(path);
    if (
      recent &&
      Date.now() - recent.ts < 1500 &&
      recent.updatedAt === "__deleted__"
    ) {
      this.recentlyWrittenPaths.delete(path);
      return false;
    }
    for (const [cardId, fPath] of this.filePathByCardId.entries()) {
      if (fPath === path) {
        const projectId = this.removeFromIndex(cardId);
        if (this.vectorEntries[cardId]) {
          delete this.vectorEntries[cardId];
          this.scheduleVectorSave();
        }
        this.emitChange(projectId);
        return true;
      }
    }
    return false;
  }
}

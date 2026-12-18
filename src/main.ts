import {
  MarkdownView,
  Notice,
  Plugin,
  TAbstractFile,
  TFile,
  requestUrl,
} from "obsidian";
import { parseMarkdownBlocks, findBlockAtLine } from "./anchor/blockParser";
import { ThreadManager } from "./core/threadManager";
import { createBlockMindEditorExtension } from "./editor/livePreviewExtension";
import {
  NotebookViewBridge,
  findActiveCellBlockInLeaf,
  isNotebookLeaf,
} from "./editor/notebookExtension";
import { createReadingViewProcessor } from "./editor/readingViewProcessor";
import { DistillService } from "./knowledge/distillService";
import {
  EmbeddingFallbackPost,
  QueryEmbeddingCache,
  fetchEmbeddingVector,
} from "./knowledge/embeddingClient";
import { KnowledgeStore } from "./knowledge/knowledgeStore";
import { mergeLearningProfile } from "./knowledge/profileResolver";
import {
  ChatOrchestrator,
  isLocalhostBaseUrl,
  resolveProviderAndModel,
} from "./llm/orchestrator";
import { completeTextOnce } from "./llm/providers";
import { ContextAssembler } from "./memory/contextAssembler";
import {
  isExcludedProjectPath,
  isProjectMemoryFilePath,
  resolveProjectForPath,
} from "./memory/projectResolver";
import { SummaryCacheStore } from "./memory/summaryCache";
import { SummaryService } from "./memory/summaryService";
import {
  isSupportedStudyFile,
  toReadableStudyContent,
} from "./notebook/notebookParser";
import { BM25Index } from "./retrieval/bm25Index";
import { SidecarStore } from "./storage/sidecarStore";
import {
  DEFAULT_LEARNING_PROFILE,
  DEFAULT_SETTINGS,
  PluginSettings,
  ProjectLearningProfile,
  ProviderConfig,
} from "./types/models";
import { BlockMindSettingTab, BlockMindPluginHost } from "./ui/settingsTab";
import {
  BlockMindSidebarView,
  VIEW_TYPE_BLOCKMIND_SIDEBAR,
} from "./ui/sidebarView";
import { normalizeVaultPath } from "./utils/paths";

export default class BlockMindPlugin
  extends Plugin
  implements BlockMindPluginHost
{
  settings: PluginSettings = DEFAULT_SETTINGS;
  sidecarStore!: SidecarStore;
  bm25!: BM25Index;
  summaryCache!: SummaryCacheStore;
  summaryService!: SummaryService;
  knowledgeStore!: KnowledgeStore;
  distillService!: DistillService;
  contextAssembler!: ContextAssembler;
  orchestrator!: ChatOrchestrator;
  threadManager!: ThreadManager;
  notebookBridge!: NotebookViewBridge;
  private queryEmbeddingCache = new QueryEmbeddingCache(32);

  private fileChangeTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private notifySettingsTimer: ReturnType<typeof setTimeout> | null = null;
  private isBackfillingCommand = false;
  private viewActionButtons = new Map<MarkdownView, HTMLElement>();

  async onload(): Promise<void> {
    await this.loadSettings();
    this.applyBodyStyleClasses();

    const pluginDir =
      this.manifest.dir ||
      normalizeVaultPath(
        `${this.app.vault.configDir}/plugins/${this.manifest.id}`
      );

    this.sidecarStore = new SidecarStore(this.app, () => this.settings);
    this.bm25 = new BM25Index();
    this.summaryCache = new SummaryCacheStore(this.app, pluginDir);
    this.knowledgeStore = new KnowledgeStore(
      this.app,
      () => this.settings,
      pluginDir
    );

    const resolveUsableSummaryTarget = () => {
      try {
        const primary = resolveProviderAndModel(this.settings, undefined, true);
        if (
          Boolean(primary.provider.apiKey.trim()) ||
          isLocalhostBaseUrl(primary.provider.baseUrl)
        ) {
          return primary;
        }
      } catch {
        // Fall back below
      }
      const fallback = resolveProviderAndModel(this.settings, undefined, false);
      if (
        Boolean(fallback.provider.apiKey.trim()) ||
        isLocalhostBaseUrl(fallback.provider.baseUrl)
      ) {
        return fallback;
      }
      throw new Error("未配置可用的摘要或对话模型 Key");
    };

    const canCallSummaryModel = (): boolean => {
      try {
        resolveUsableSummaryTarget();
        return true;
      } catch {
        return false;
      }
    };

    this.summaryService = new SummaryService(
      this.app,
      this.summaryCache,
      () => this.settings,
      async (sysPrompt, userPrompt, signal) => {
        const { provider, model } = resolveUsableSummaryTarget();
        return completeTextOnce(provider, model, sysPrompt, userPrompt, signal);
      },
      canCallSummaryModel
    );

    this.distillService = new DistillService(
      this.app,
      this.knowledgeStore,
      () => this.settings,
      async (sysPrompt, userPrompt, signal, maxTokens) => {
        const { provider, model } = resolveUsableSummaryTarget();
        return completeTextOnce(
          provider,
          model,
          sysPrompt,
          userPrompt,
          signal,
          maxTokens ?? 360
        );
      },
      canCallSummaryModel,
      async (text, profile, signal) => {
        const vec = await this.embedQuery(text, profile, signal);
        if (!vec || !profile.embedding) return null;
        return {
          modelKey: `${profile.embedding.providerId}::${profile.embedding.model}`,
          vector: vec,
        };
      }
    );

    this.contextAssembler = new ContextAssembler(
      this.app,
      this.bm25,
      this.summaryService,
      () => this.settings,
      this.knowledgeStore,
      (text, profile, signal) => this.embedQuery(text, profile, signal)
    );

    this.orchestrator = new ChatOrchestrator(
      this.app,
      this.contextAssembler,
      this.bm25,
      this.summaryCache,
      () => this.settings,
      this.knowledgeStore
    );

    this.threadManager = new ThreadManager(
      this.app,
      this.sidecarStore,
      this.orchestrator,
      () => this.settings,
      this.knowledgeStore,
      this.distillService
    );
    this.threadManager.setOpenSidebarHandler(() => {
      void this.activateSidebarView();
    });

    this.registerView(
      VIEW_TYPE_BLOCKMIND_SIDEBAR,
      (leaf) =>
        new BlockMindSidebarView(
          leaf,
          this.threadManager,
          this.sidecarStore,
          () => this.settings,
          this.knowledgeStore
        )
    );

    this.registerEditorExtension(
      createBlockMindEditorExtension(
        this.app,
        this.threadManager,
        () => this.settings
      )
    );

    this.registerMarkdownPostProcessor(
      createReadingViewProcessor(
        this.app,
        this.threadManager,
        () => this.settings
      ),
      100
    );

    this.notebookBridge = new NotebookViewBridge(
      this.app,
      this.threadManager,
      () => this.settings
    );

    this.addSettingTab(new BlockMindSettingTab(this.app, this));

    this.addRibbonIcon("sparkles", "打开 BlockMind 学习复习侧边栏", () => {
      void this.activateSidebarView();
    });

    this.registerCommandsAndMenus();

    this.registerEvent(
      this.app.workspace.on("layout-change", () => {
        this.ensureMarkdownViewActions();
      })
    );
    this.registerEvent(
      this.app.workspace.on("active-leaf-change", () => {
        this.ensureMarkdownViewActions();
      })
    );

    this.app.workspace.onLayoutReady(() => {
      this.ensureMarkdownViewActions();
      void this.ensureSidebarLeaf();
      this.notebookBridge.start();
      void this.initializeStores();
    });
  }

  onunload(): void {
    for (const btn of this.viewActionButtons.values()) {
      btn.remove();
    }
    this.viewActionButtons.clear();
    for (const timer of this.fileChangeTimers.values()) {
      clearTimeout(timer);
    }
    this.fileChangeTimers.clear();
    if (this.notifySettingsTimer) {
      clearTimeout(this.notifySettingsTimer);
      this.notifySettingsTimer = null;
    }
    this.threadManager?.dispose();
    this.notebookBridge?.destroy();
    this.distillService?.dispose();
    document.body.removeClass(
      "blockmind-id-subtle",
      "blockmind-id-hidden",
      "blockmind-id-visible"
    );
    void this.summaryCache?.flush();
    void this.knowledgeStore?.flush();
  }

  private async initializeStores(): Promise<void> {
    await Promise.all([
      this.sidecarStore.loadAll(),
      this.summaryCache.load(),
      this.knowledgeStore.loadAll(),
    ]);
    await this.rebuildProjectIndex();
    this.registerVaultWatchers();
    this.threadManager.notifyExternalChange();
  }

  private scheduleFileChanged(file: TFile): void {
    const prev = this.fileChangeTimers.get(file.path);
    if (prev) clearTimeout(prev);
    this.fileChangeTimers.set(
      file.path,
      setTimeout(() => {
        this.fileChangeTimers.delete(file.path);
        void this.handleFileChanged(file);
      }, 350)
    );
  }

  private registerVaultWatchers(): void {
    this.registerEvent(
      this.app.vault.on("create", (file) => {
        if (file instanceof TFile && isSupportedStudyFile(file)) {
          this.scheduleFileChanged(file);
        }
      })
    );

    this.registerEvent(
      this.app.vault.on("modify", (file) => {
        if (file instanceof TFile && isSupportedStudyFile(file)) {
          this.scheduleFileChanged(file);
        }
      })
    );

    this.registerEvent(
      this.app.vault.on("delete", (file) => {
        if (file instanceof TFile && isSupportedStudyFile(file)) {
          const t = this.fileChangeTimers.get(file.path);
          if (t) {
            clearTimeout(t);
            this.fileChangeTimers.delete(file.path);
          }
          this.handleFileDeleted(file);
        }
      })
    );

    this.registerEvent(
      this.app.vault.on("rename", (file, oldPath) => {
        if (file instanceof TFile && isSupportedStudyFile(file)) {
          const t = this.fileChangeTimers.get(oldPath);
          if (t) {
            clearTimeout(t);
            this.fileChangeTimers.delete(oldPath);
          }
          void this.handleFileRenamed(file, oldPath);
        }
      })
    );
  }

  private async handleFileChanged(file: TFile): Promise<void> {
    if (await this.knowledgeStore.reloadCardFile(file)) {
      return;
    }
    if (await this.sidecarStore.reloadSidecarFile(file)) {
      this.threadManager.notifyExternalChange();
      return;
    }
    if (
      isExcludedProjectPath(file.path, this.settings) ||
      isProjectMemoryFilePath(file.path, this.settings)
    ) {
      return;
    }
    const raw = await this.app.vault.cachedRead(file);
    const content = toReadableStudyContent(file.path, raw);
    const project = resolveProjectForPath(file.path, this.settings);
    this.bm25.indexDocument(file.path, project.id, content);
    const ext = file.extension.toLowerCase();
    if (ext === "ipynb" || ext === "md") {
      this.threadManager.notifyExternalChange(file.path);
    }
  }

  private handleFileDeleted(file: TAbstractFile): void {
    if (this.knowledgeStore.handleCardDelete(file.path)) {
      return;
    }
    if (this.sidecarStore.handleSidecarDelete(file.path)) {
      this.threadManager.notifyExternalChange();
      return;
    }
    this.bm25.removeDocument(file.path);
    this.summaryCache.deleteNote(file.path);
  }

  private async handleFileRenamed(file: TFile, oldPath: string): Promise<void> {
    if (await this.knowledgeStore.handleCardRename(oldPath, file.path)) {
      this.threadManager.notifyExternalChange();
      return;
    }
    this.bm25.removeDocument(oldPath);
    const nextProject = resolveProjectForPath(file.path, this.settings);
    if (
      !isExcludedProjectPath(file.path, this.settings) &&
      !isProjectMemoryFilePath(file.path, this.settings)
    ) {
      const raw = await this.app.vault.cachedRead(file);
      const content = toReadableStudyContent(file.path, raw);
      this.bm25.indexDocument(file.path, nextProject.id, content);
      this.summaryCache.renameNote(oldPath, file.path);
    } else {
      this.summaryCache.deleteNote(oldPath);
    }

    if (!isExcludedProjectPath(oldPath, this.settings)) {
      await this.sidecarStore.handleSourceRename(
        oldPath,
        file.path,
        nextProject.id
      );
      await this.knowledgeStore.handleSourceRename(
        oldPath,
        file.path,
        nextProject.id
      );
      this.threadManager.notifyExternalChange(file.path);
    }
  }

  async reloadSidecarsAndIndex(): Promise<void> {
    await Promise.all([
      this.sidecarStore.loadAll(),
      this.knowledgeStore.loadAll(),
    ]);
    await this.rebuildProjectIndex();
    this.threadManager.notifyExternalChange();
  }

  async embedQuery(
    text: string,
    profile: ProjectLearningProfile,
    signal?: AbortSignal
  ): Promise<Float32Array | null> {
    const emb = profile.embedding;
    if (!emb?.enabled || !emb.model.trim()) return null;
    const provider = this.settings.providers.find(
      (p) => p.id === emb.providerId
    );
    if (!provider) return null;

    const key = `${provider.id}::${emb.model}::${text.trim()}`;
    const cached = this.queryEmbeddingCache.get(key);
    if (cached) return cached;

    const fallbackPost: EmbeddingFallbackPost = async (url, headers, body) => {
      const res = await requestUrl({
        url,
        method: "POST",
        headers,
        body,
        throw: false,
      });
      return { status: res.status, text: res.text || "" };
    };

    const vec = await fetchEmbeddingVector(provider, emb.model, text, {
      signal,
      fallbackPost,
    });
    if (vec) {
      this.queryEmbeddingCache.set(key, vec);
    }
    return vec;
  }

  async rebuildProjectIndex(): Promise<void> {
    this.bm25.clear();
    const files = this.app.vault.getFiles();
    for (const file of files) {
      if (!isSupportedStudyFile(file)) continue;
      if (
        isExcludedProjectPath(file.path, this.settings) ||
        isProjectMemoryFilePath(file.path, this.settings)
      ) {
        continue;
      }
      const raw = await this.app.vault.cachedRead(file);
      const content = toReadableStudyContent(file.path, raw);
      const project = resolveProjectForPath(file.path, this.settings);
      this.bm25.indexDocument(file.path, project.id, content);
    }
  }

  private registerCommandsAndMenus(): void {
    this.addCommand({
      id: "open-blockmind-sidebar",
      name: "打开侧边栏（本篇问答目录 & 全局复习）",
      callback: () => void this.activateSidebarView(),
    });

    this.addCommand({
      id: "ask-ai-at-cursor-block",
      name: "在当前段落 / Notebook 单元格下添加对话",
      callback: async () => {
        const mdView = this.app.workspace.getActiveViewOfType(MarkdownView);
        if (mdView?.file && mdView.editor) {
          const filePath = mdView.file.path;
          if (isExcludedProjectPath(filePath, this.settings)) return;
          const blocks = parseMarkdownBlocks(mdView.editor.getValue());
          const target = findBlockAtLine(blocks, mdView.editor.getCursor().line);
          if (!target) {
            new Notice("未识别到可挂载的段落或列表块。");
            return;
          }
          const quote = mdView.editor.getSelection()?.trim() || "";
          this.threadManager.openEphemeralComposer(filePath, target, {
            initialQuote:
              quote && quote.length <= 1200 ? quote : quote.slice(0, 1200) || undefined,
          });
          return;
        }

        const leaf = this.app.workspace.getMostRecentLeaf();
        if (leaf && isNotebookLeaf(leaf)) {
          const activeCell = await findActiveCellBlockInLeaf(this.app, leaf);
          if (!activeCell || isExcludedProjectPath(activeCell.filePath, this.settings)) {
            return;
          }
          const quote = window.getSelection()?.toString().trim() || "";
          this.threadManager.openEphemeralComposer(
            activeCell.filePath,
            activeCell.block,
            { initialQuote: quote && quote.length <= 1200 ? quote : undefined }
          );
        }
      },
    });

    this.addCommand({
      id: "mastery-check-at-cursor-block",
      name: "对当前段落 / Notebook 单元格练习掌握度",
      callback: async () => {
        const mdView = this.app.workspace.getActiveViewOfType(MarkdownView);
        if (mdView?.file && mdView.editor) {
          const filePath = mdView.file.path;
          if (isExcludedProjectPath(filePath, this.settings)) return;
          const blocks = parseMarkdownBlocks(mdView.editor.getValue());
          const target = findBlockAtLine(blocks, mdView.editor.getCursor().line);
          if (!target) return;
          const candidates = target.blockId
            ? this.sidecarStore.getThreadsForBlock(filePath, target.blockId)
            : [];
          const existing =
            candidates.length > 0
              ? this.threadManager.getActiveBranchForBlock(filePath, candidates)
              : undefined;
          void this.threadManager.sendMessage({
            sourcePath: filePath,
            block: target,
            existingThreadId: existing?.threadId,
            userText: "",
            masteryAction: "quiz",
          });
          return;
        }

        const leaf = this.app.workspace.getMostRecentLeaf();
        if (leaf && isNotebookLeaf(leaf)) {
          const activeCell = await findActiveCellBlockInLeaf(this.app, leaf);
          if (!activeCell || isExcludedProjectPath(activeCell.filePath, this.settings)) {
            return;
          }
          const candidates = activeCell.block.blockId
            ? this.sidecarStore.getThreadsForBlock(
                activeCell.filePath,
                activeCell.block.blockId
              )
            : [];
          const existing =
            candidates.length > 0
              ? this.threadManager.getActiveBranchForBlock(
                  activeCell.filePath,
                  candidates
                )
              : undefined;
          void this.threadManager.sendMessage({
            sourcePath: activeCell.filePath,
            block: activeCell.block,
            existingThreadId: existing?.threadId,
            userText: "",
            masteryAction: "quiz",
          });
        }
      },
    });

    this.addCommand({
      id: "expand-all-threads-in-note",
      name: "展开当前笔记的所有段落对话",
      callback: () => {
        const file = this.app.workspace.getActiveFile();
        if (file) {
          void this.threadManager.expandAllInFile(file.path);
        }
      },
    });

    this.addCommand({
      id: "collapse-all-threads-in-note",
      name: "折叠当前笔记的所有段落对话",
      callback: () => {
        const file = this.app.workspace.getActiveFile();
        if (file) {
          this.threadManager.collapseAllInFile(file.path);
        }
      },
    });

    this.addCommand({
      id: "backfill-project-knowledge",
      name: "批量蒸馏当前项目历史问答入知识库",
      callback: async () => {
        if (this.isBackfillingCommand) {
          new Notice("正在批量蒸馏中，请稍候。");
          return;
        }
        this.isBackfillingCommand = true;
        const activePath = this.app.workspace.getActiveFile()?.path || "";
        const project = resolveProjectForPath(activePath, this.settings);
        const threads = this.sidecarStore
          .getAllThreads()
          .filter((t) => t.projectId === project.id);
        const notice = new Notice("正在整理当前项目历史问答...", 0);
        try {
          const res = await this.distillService.backfillProjectThreads(
            project,
            threads,
            (done, total) => {
              notice.setMessage(`BlockMind 历史蒸馏 (${done}/${total})`);
            }
          );
          notice.hide();
          new Notice(
            `历史蒸馏完成：新增/更新 ${res.createdOrUpdated} 张知识卡。`
          );
        } catch (err) {
          notice.hide();
          new Notice(
            `批量蒸馏中断: ${err instanceof Error ? err.message : String(err)}`
          );
        } finally {
          this.isBackfillingCommand = false;
        }
      },
    });

    this.registerEvent(
      this.app.workspace.on("editor-menu", (menu, editor, info) => {
        const filePath = info.file?.path;
        if (!filePath || isExcludedProjectPath(filePath, this.settings)) return;
        menu.addItem((item) => {
          item
            .setTitle("✦ 在此段落向 AI 提问 (BlockMind)")
            .setIcon("sparkles")
            .onClick(() => {
              const blocks = parseMarkdownBlocks(editor.getValue());
              const target = findBlockAtLine(blocks, editor.getCursor().line);
              if (!target) return;
              const quote = editor.getSelection()?.trim() || "";
              this.threadManager.openEphemeralComposer(filePath, target, {
                initialQuote:
                  quote && quote.length <= 1200
                    ? quote
                    : quote.slice(0, 1200) || undefined,
              });
            });
        });
      })
    );
  }

  private ensureMarkdownViewActions(): void {
    for (const [view, btn] of this.viewActionButtons.entries()) {
      if (!btn.isConnected) {
        this.viewActionButtons.delete(view);
      }
    }
    for (const leaf of this.app.workspace.getLeavesOfType("markdown")) {
      const view = leaf.view;
      if (!(view instanceof MarkdownView)) continue;
      const existing = this.viewActionButtons.get(view);
      if (existing && existing.isConnected) continue;
      if (typeof view.addAction !== "function") continue;
      const btn = view.addAction(
        "sparkles",
        "打开 BlockMind 学习复习侧边栏",
        () => {
          void this.activateSidebarView();
        }
      );
      btn.addClass("blockmind-view-action");
      this.viewActionButtons.set(view, btn);
    }
  }

  private async ensureSidebarLeaf(): Promise<void> {
    const { workspace } = this.app;
    if (workspace.getLeavesOfType(VIEW_TYPE_BLOCKMIND_SIDEBAR).length > 0) {
      return;
    }
    try {
      const rightLeaf = workspace.getRightLeaf(false);
      if (rightLeaf) {
        await rightLeaf.setViewState({
          type: VIEW_TYPE_BLOCKMIND_SIDEBAR,
          active: false,
        });
      }
    } catch {
      // Ignore if workspace does not expose a right sidebar
    }
  }

  async activateSidebarView(): Promise<void> {
    const { workspace } = this.app;
    let leaf = workspace.getLeavesOfType(VIEW_TYPE_BLOCKMIND_SIDEBAR)[0];
    if (!leaf) {
      const rightLeaf = workspace.getRightLeaf(false);
      if (rightLeaf) {
        leaf = rightLeaf;
        await leaf.setViewState({
          type: VIEW_TYPE_BLOCKMIND_SIDEBAR,
          active: true,
        });
      }
    }
    if (leaf) {
      workspace.revealLeaf(leaf);
    }
  }

  async loadSettings(): Promise<void> {
    const saved = (await this.loadData()) as Partial<PluginSettings> | null;
    this.settings = {
      ...DEFAULT_SETTINGS,
      ...(saved || {}),
      providers: mergeProviders(
        DEFAULT_SETTINGS.providers,
        saved?.providers
      ),
      quickPrompts:
        Array.isArray(saved?.quickPrompts) && saved.quickPrompts.length > 0
          ? saved.quickPrompts
          : DEFAULT_SETTINGS.quickPrompts.map((p) => ({ ...p })),
      learningProfile: mergeLearningProfile(
        DEFAULT_LEARNING_PROFILE,
        saved?.learningProfile
      ),
    };
  }

  async saveSettings(): Promise<void> {
    await this.saveData(this.settings);
    this.applyBodyStyleClasses();
    if (this.notifySettingsTimer) clearTimeout(this.notifySettingsTimer);
    this.notifySettingsTimer = setTimeout(() => {
      this.notifySettingsTimer = null;
      this.threadManager?.notifyExternalChange();
    }, 150);
  }

  private applyBodyStyleClasses(): void {
    document.body.removeClass(
      "blockmind-id-subtle",
      "blockmind-id-hidden",
      "blockmind-id-visible"
    );
    document.body.addClass(`blockmind-id-${this.settings.hideBlockIdStyle}`);
  }
}

function mergeProviders(
  defaults: ProviderConfig[],
  saved?: ProviderConfig[]
): ProviderConfig[] {
  if (!saved || saved.length === 0) {
    return defaults.map((d) => ({ ...d, models: [...d.models] }));
  }
  return saved.map((p) => ({ ...p, models: [...(p.models || [])] }));
}

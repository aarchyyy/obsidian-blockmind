import { MarkdownView, Notice, Plugin, TAbstractFile, TFile } from "obsidian";
import { parseMarkdownBlocks, findBlockAtLine } from "./anchor/blockParser";
import { ThreadManager } from "./core/threadManager";
import { createBlockMindEditorExtension } from "./editor/livePreviewExtension";
import {
  NotebookViewBridge,
  findActiveCellBlockInLeaf,
  isNotebookLeaf,
} from "./editor/notebookExtension";
import { createReadingViewProcessor } from "./editor/readingViewProcessor";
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
  DEFAULT_SETTINGS,
  PluginSettings,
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
  contextAssembler!: ContextAssembler;
  orchestrator!: ChatOrchestrator;
  threadManager!: ThreadManager;
  notebookBridge!: NotebookViewBridge;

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

    this.summaryService = new SummaryService(
      this.app,
      this.summaryCache,
      () => this.settings,
      async (sysPrompt, userPrompt, signal) => {
        const { provider, model } = resolveProviderAndModel(
          this.settings,
          undefined,
          true
        );
        return completeTextOnce(provider, model, sysPrompt, userPrompt, signal);
      },
      () => {
        try {
          const { provider } = resolveProviderAndModel(
            this.settings,
            undefined,
            true
          );
          return (
            Boolean(provider.apiKey.trim()) ||
            isLocalhostBaseUrl(provider.baseUrl)
          );
        } catch {
          return false;
        }
      }
    );

    this.contextAssembler = new ContextAssembler(
      this.app,
      this.bm25,
      this.summaryService,
      () => this.settings
    );

    this.orchestrator = new ChatOrchestrator(
      this.app,
      this.contextAssembler,
      this.bm25,
      this.summaryCache,
      () => this.settings
    );

    this.threadManager = new ThreadManager(
      this.app,
      this.sidecarStore,
      this.orchestrator,
      () => this.settings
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
          () => this.settings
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
      )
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

    this.app.workspace.onLayoutReady(() => {
      this.notebookBridge.start();
      void this.initializeStores();
    });
  }

  onunload(): void {
    this.notebookBridge?.destroy();
    document.body.removeClass(
      "blockmind-id-subtle",
      "blockmind-id-hidden",
      "blockmind-id-visible"
    );
    void this.summaryCache?.flush();
  }

  private async initializeStores(): Promise<void> {
    await Promise.all([this.sidecarStore.loadAll(), this.summaryCache.load()]);
    await this.rebuildProjectIndex();
    this.registerVaultWatchers();
    this.threadManager.notifyExternalChange();
  }

  private registerVaultWatchers(): void {
    this.registerEvent(
      this.app.vault.on("create", (file) => {
        if (file instanceof TFile && isSupportedStudyFile(file)) {
          void this.handleFileChanged(file);
        }
      })
    );

    this.registerEvent(
      this.app.vault.on("modify", (file) => {
        if (file instanceof TFile && isSupportedStudyFile(file)) {
          void this.handleFileChanged(file);
        }
      })
    );

    this.registerEvent(
      this.app.vault.on("delete", (file) => {
        if (file instanceof TFile && isSupportedStudyFile(file)) {
          this.handleFileDeleted(file);
        }
      })
    );

    this.registerEvent(
      this.app.vault.on("rename", (file, oldPath) => {
        if (file instanceof TFile && isSupportedStudyFile(file)) {
          void this.handleFileRenamed(file, oldPath);
        }
      })
    );
  }

  private async handleFileChanged(file: TFile): Promise<void> {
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
    if (file.extension.toLowerCase() === "ipynb") {
      this.threadManager.notifyExternalChange(file.path);
    }
  }

  private handleFileDeleted(file: TAbstractFile): void {
    if (this.sidecarStore.handleSidecarDelete(file.path)) {
      this.threadManager.notifyExternalChange();
      return;
    }
    this.bm25.removeDocument(file.path);
    this.summaryCache.deleteNote(file.path);
  }

  private async handleFileRenamed(file: TFile, oldPath: string): Promise<void> {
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
      this.threadManager.notifyExternalChange(file.path);
    }
  }

  async reloadSidecarsAndIndex(): Promise<void> {
    await this.sidecarStore.loadAll();
    await this.rebuildProjectIndex();
    this.threadManager.notifyExternalChange();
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
          const quote = mdView.editor.getSelection()?.trim();
          this.threadManager.openEphemeralComposer(filePath, target, {
            initialQuote: quote || undefined,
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
          const existing = target.blockId
            ? this.sidecarStore.getThreadsForBlock(filePath, target.blockId)[0]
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
          const existing = activeCell.block.blockId
            ? this.sidecarStore.getThreadsForBlock(
                activeCell.filePath,
                activeCell.block.blockId
              )[0]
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
              const quote = editor.getSelection()?.trim();
              this.threadManager.openEphemeralComposer(filePath, target, {
                initialQuote: quote || undefined,
              });
            });
        });
      })
    );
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
        saved?.quickPrompts && saved.quickPrompts.length > 0
          ? saved.quickPrompts
          : DEFAULT_SETTINGS.quickPrompts.map((p) => ({ ...p })),
    };
  }

  async saveSettings(): Promise<void> {
    await this.saveData(this.settings);
    this.applyBodyStyleClasses();
    this.threadManager?.notifyExternalChange();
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

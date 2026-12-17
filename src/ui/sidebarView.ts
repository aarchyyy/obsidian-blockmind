import { ItemView, MarkdownView, Notice, TFile, WorkspaceLeaf } from "obsidian";
import { resolveThreadsForDocument } from "../anchor/blockAnchorEngine";
import { ThreadManager } from "../core/threadManager";
import { findActiveCellBlockInLeaf, isNotebookLeaf } from "../editor/notebookExtension";
import { RELATION_LABELS } from "../knowledge/hybridRetriever";
import { KnowledgeStore } from "../knowledge/knowledgeStore";
import { resolveProjectForPath } from "../memory/projectResolver";
import {
  isNotebookPath,
  isSupportedStudyFile,
  parseDocumentBlocks,
} from "../notebook/notebookParser";
import { SidecarStore } from "../storage/sidecarStore";
import type {
  KnowledgeCard,
  MasteryStatus,
  ParsedBlock,
  PluginSettings,
  ThreadDocument,
} from "../types/models";
import { KnowledgeCardEditModal } from "./modals";
import { ThreadCardView } from "./threadCardComponent";

export const VIEW_TYPE_BLOCKMIND_SIDEBAR = "blockmind-sidebar";

type SidebarTab = "pinned" | "outline" | "knowledge" | "search";

const MASTERY_LABELS: Record<MasteryStatus, string> = {
  unassessed: "未评估",
  learning: "待消化",
  shaky: "一知半解",
  mastered: "已掌握",
};

/**
 * Right-hand sidebar view providing:
 * 1. Pinned wide-screen thread view (synced with inline card);
 * 2. Active note Q&A outline + Expand/Collapse All + Orphan recovery;
 * 3. Cross-project global Q&A & mastery review search.
 */
export class BlockMindSidebarView extends ItemView {
  private activeTab: SidebarTab = "outline";
  private outlineFilter: MasteryStatus | "all" | "starred" = "all";
  private searchQuery = "";
  private filterMastery: MasteryStatus | "all" = "all";
  private filterStarredOnly = false;
  private filterCurrentNoteOnly = false;
  private filterProjectId = "all";
  private knowledgeQuery = "";
  private knowledgeMastery: MasteryStatus | "all" = "all";
  private knowledgeConceptFilter = "";
  private knowledgeProjectId = "";
  private knowledgeSearchTimer: ReturnType<typeof setTimeout> | null = null;
  private deleteArmedCardId: string | null = null;
  private deleteArmTimer: ReturnType<typeof setTimeout> | null = null;
  private refreshKnowledgeListFn: (() => void) | null = null;
  private lastActiveFilePath = "";
  private pinnedCardView: ThreadCardView | null = null;
  private pinnedThreadIdSnapshot: string | null = null;
  private renderSeq = 0;
  private unsubs: Array<() => void> = [];

  constructor(
    leaf: WorkspaceLeaf,
    private threadManager: ThreadManager,
    private sidecarStore: SidecarStore,
    private getSettings: () => PluginSettings,
    private knowledgeStore?: KnowledgeStore
  ) {
    super(leaf);
  }

  getViewType(): string {
    return VIEW_TYPE_BLOCKMIND_SIDEBAR;
  }

  getDisplayText(): string {
    return "BlockMind 学习复习";
  }

  getIcon(): string {
    return "sparkles";
  }

  async onOpen(): Promise<void> {
    const intent = this.threadManager.consumePendingSidebarIntent();
    if (intent.tab) {
      this.activeTab = intent.tab;
    }
    if (intent.cardId) {
      const card = this.knowledgeStore?.getCard(intent.cardId);
      if (card) {
        this.knowledgeProjectId = card.projectId;
        this.knowledgeQuery = card.coreQuestion.slice(0, 24);
        this.knowledgeMastery = "all";
        this.knowledgeConceptFilter = "";
      }
    }
    this.lastActiveFilePath = this.app.workspace.getActiveFile()?.path || "";

    this.unsubs.push(
      this.threadManager.on("threads-changed", () => {
        if (
          this.activeTab === "pinned" &&
          this.pinnedCardView &&
          this.threadManager.pinnedThreadId === this.pinnedThreadIdSnapshot
        ) {
          return;
        }
        void this.render();
      }),
      this.threadManager.on("ui-state-changed", (payload) => {
        if (payload?.sidebarTab === "knowledge") {
          this.activeTab = "knowledge";
          this.threadManager.consumePendingSidebarIntent();
          if (typeof payload?.cardId === "string" && payload.cardId) {
            const card = this.knowledgeStore?.getCard(payload.cardId);
            if (card) {
              this.knowledgeProjectId = card.projectId;
              this.knowledgeQuery = card.coreQuestion.slice(0, 24);
              this.knowledgeMastery = "all";
              this.knowledgeConceptFilter = "";
            }
          }
          void this.render();
          return;
        }
        if (payload?.sidebarAction === "pin") {
          this.activeTab = "pinned";
          this.threadManager.consumePendingSidebarIntent();
          void this.render();
          return;
        }
        if (payload?.sidebarAction === "unpin") {
          void this.render();
          return;
        }
        if (
          this.activeTab === "pinned" &&
          this.pinnedCardView &&
          this.threadManager.pinnedThreadId === this.pinnedThreadIdSnapshot
        ) {
          return;
        }
        if (this.activeTab === "pinned") {
          void this.render();
        }
      }),
      this.threadManager.on("knowledge-changed", () => {
        if (this.activeTab === "knowledge") {
          if (this.refreshKnowledgeListFn) {
            this.refreshKnowledgeListFn();
          } else {
            void this.render();
          }
        }
      })
    );

    this.registerEvent(
      this.app.workspace.on("active-leaf-change", (leaf) => {
        if (!leaf || leaf === this.leaf || leaf.view === this) return;
        const activePath = this.app.workspace.getActiveFile()?.path || "";
        if (activePath === this.lastActiveFilePath) return;
        this.lastActiveFilePath = activePath;
        if (
          this.activeTab === "outline" ||
          this.activeTab === "knowledge" ||
          this.filterCurrentNoteOnly
        ) {
          void this.render();
        }
      })
    );

    await this.render();
  }

  async onClose(): Promise<void> {
    ++this.renderSeq;
    if (this.knowledgeSearchTimer) {
      clearTimeout(this.knowledgeSearchTimer);
      this.knowledgeSearchTimer = null;
    }
    if (this.deleteArmTimer) {
      clearTimeout(this.deleteArmTimer);
      this.deleteArmTimer = null;
    }
    this.refreshKnowledgeListFn = null;
    for (const u of this.unsubs) u();
    this.unsubs = [];
    this.disposePinnedCard();
  }

  switchTab(tab: SidebarTab): void {
    this.activeTab = tab;
    void this.render();
  }

  private disposePinnedCard(): void {
    if (this.pinnedCardView) {
      this.pinnedCardView.unload();
      this.pinnedCardView = null;
    }
    this.pinnedThreadIdSnapshot = null;
  }

  async render(): Promise<void> {
    const seq = ++this.renderSeq;
    this.refreshKnowledgeListFn = null;
    this.disposePinnedCard();
    const container = this.contentEl;
    container.empty();
    container.addClass("blockmind-sidebar");

    // Top Tabs
    const tabBar = container.createDiv({ cls: "blockmind-sidebar-tabs" });
    const tabs: Array<{ id: SidebarTab; label: string }> = [
      { id: "pinned", label: "当前对话" },
      { id: "outline", label: "本篇问答" },
      { id: "knowledge", label: "知识库" },
      { id: "search", label: "全局复习" },
    ];
    for (const tab of tabs) {
      const btn = tabBar.createEl("button", {
        text: tab.label,
        cls:
          this.activeTab === tab.id
            ? "blockmind-sidebar-tab is-active"
            : "blockmind-sidebar-tab",
      });
      btn.onclick = () => {
        this.activeTab = tab.id;
        void this.render();
      };
    }

    const body = container.createDiv({ cls: "blockmind-sidebar-body" });

    if (this.activeTab === "pinned") {
      await this.renderPinnedTab(body, seq);
    } else if (this.activeTab === "outline") {
      await this.renderOutlineTab(body, seq);
    } else if (this.activeTab === "knowledge") {
      this.renderKnowledgeTab(body);
    } else {
      this.renderSearchTab(body);
    }
  }

  private async renderPinnedTab(
    container: HTMLElement,
    seq: number
  ): Promise<void> {
    const pinnedId = this.threadManager.pinnedThreadId;
    const thread = pinnedId
      ? this.threadManager.getThread(pinnedId)
      : undefined;

    if (!thread) {
      const empty = container.createDiv({ cls: "blockmind-sidebar-empty" });
      empty.createEl("p", {
        text: "尚未固定任何段落对话到侧边栏。",
      });
      empty.createEl("p", {
        text: "在笔记任意段落卡片上点击「◫」（在侧边栏打开），即可在此宽屏查看代码/长推理，并与内联卡片实时同步。",
        cls: "blockmind-muted",
      });
      return;
    }

    const topMeta = container.createDiv({ cls: "blockmind-pinned-meta" });
    const jumpLink = topMeta.createEl("button", {
      text: `定位 · ${thread.sourcePath}`,
      cls: "blockmind-mini-btn",
    });
    jumpLink.onclick = () =>
      void this.threadManager.jumpToBlock(
        thread.sourcePath,
        thread.blockId,
        thread.threadId
      );

    const unpinBtn = topMeta.createEl("button", {
      text: "取消固定",
      cls: "blockmind-mini-btn",
    });
    unpinBtn.onclick = () => this.threadManager.pinToSidebar(null);

    const file = this.app.vault.getAbstractFileByPath(thread.sourcePath);
    let block: ParsedBlock = {
      blockId: thread.blockId,
      type: thread.blockType,
      startLine: 0,
      endLine: 0,
      anchorLine: 0,
      text: thread.blockExcerpt,
      cleanText: thread.blockExcerpt,
      headingPath: thread.headingPath,
      fingerprint: thread.blockFingerprint,
      contentHash: thread.blockHash,
    };
    let isStale = false;
    let siblingThreads = [thread];

    if (file instanceof TFile) {
      const content = await this.app.vault.cachedRead(file);
      if (seq !== this.renderSeq) return;
      const allForSource = this.sidecarStore.getThreadsForSource(file.path);
      const resolved = resolveThreadsForDocument(content, allForSource, file.path);
      const found = resolved.attached.find((a) =>
        a.threads.some((t) => t.threadId === thread.threadId)
      );
      if (found) {
        block = found.block;
        isStale = found.isStale;
        siblingThreads = found.threads;
      }
    }

    const cardHost = container.createDiv({ cls: "blockmind-sidebar-card-host" });
    this.pinnedThreadIdSnapshot = thread.threadId;
    this.pinnedCardView = new ThreadCardView(
      this.app,
      cardHost,
      this.threadManager,
      this.getSettings,
      {
        sourcePath: thread.sourcePath,
        block,
        threads: siblingThreads,
        isStale,
        forceExpanded: true,
      }
    );
    this.pinnedCardView.load();
  }

  private async renderOutlineTab(
    container: HTMLElement,
    seq: number
  ): Promise<void> {
    const activeFile = this.app.workspace.getActiveFile();
    if (!activeFile || !isSupportedStudyFile(activeFile)) {
      container.createDiv({
        text: "请打开一篇 Markdown 或 Notebook (.ipynb) 笔记以查看「本篇问答目录」。",
        cls: "blockmind-sidebar-empty",
      });
      return;
    }

    const threads = this.sidecarStore.getThreadsForSource(activeFile.path);
    const content = await this.app.vault.cachedRead(activeFile);
    if (seq !== this.renderSeq) return;
    const { attached, orphaned } = resolveThreadsForDocument(
      content,
      threads,
      activeFile.path
    );

    const toolbar = container.createDiv({ cls: "blockmind-outline-toolbar" });
    toolbar.createSpan({
      text: `共 ${attached.length} 个提问段落`,
      cls: "blockmind-muted",
    });

    const btnGroup = toolbar.createDiv({ cls: "blockmind-outline-actions" });
    const expandAllBtn = btnGroup.createEl("button", {
      text: "全展开",
      cls: "blockmind-mini-btn",
    });
    expandAllBtn.onclick = () =>
      void this.threadManager.expandAllInFile(activeFile.path);

    const collapseAllBtn = btnGroup.createEl("button", {
      text: "全折叠",
      cls: "blockmind-mini-btn",
    });
    collapseAllBtn.onclick = () =>
      this.threadManager.collapseAllInFile(activeFile.path);

    if (attached.length === 0 && orphaned.length === 0) {
      const empty = container.createDiv({ cls: "blockmind-sidebar-empty" });
      empty.createEl("p", { text: "当前笔记还没有段落 AI 对话。" });
      empty.createEl("p", {
        text: "在正文或 Notebook 单元格下方点击「+ Chat」即可开始独立学习。",
        cls: "blockmind-muted",
      });
      return;
    }

    const filterRow = container.createDiv({ cls: "blockmind-outline-filters" });
    const filterChips: Array<{
      id: MasteryStatus | "all" | "starred";
      label: string;
    }> = [
      { id: "all", label: "全部" },
      { id: "learning", label: "待消化" },
      { id: "shaky", label: "一知半解" },
      { id: "mastered", label: "已掌握" },
      { id: "starred", label: "★" },
    ];
    for (const chip of filterChips) {
      const btn = filterRow.createEl("button", {
        text: chip.label,
        cls:
          this.outlineFilter === chip.id
            ? "blockmind-mini-btn is-active"
            : "blockmind-mini-btn",
      });
      btn.onclick = () => {
        this.outlineFilter = chip.id;
        void this.render();
      };
    }

    const isNb = isNotebookPath(activeFile.path);
    const list = container.createDiv({ cls: "blockmind-outline-list" });
    let visibleCount = 0;
    for (const item of attached) {
      const activeBranch =
        this.threadManager.getActiveBranchForBlock(
          activeFile.path,
          item.threads
        ) ?? item.threads[0];
      if (!activeBranch) continue;

      if (this.outlineFilter === "starred") {
        if (!activeBranch.starred && !activeBranch.messages.some((m) => m.starred)) {
          continue;
        }
      } else if (
        this.outlineFilter !== "all" &&
        activeBranch.mastery !== this.outlineFilter
      ) {
        continue;
      }
      visibleCount++;

      const row = list.createDiv({ cls: "blockmind-outline-item" });
      row.onclick = () =>
        void this.threadManager.jumpToBlock(
          activeFile.path,
          activeBranch.blockId,
          activeBranch.threadId
        );

      const topRow = row.createDiv({ cls: "blockmind-outline-item-top" });
      topRow.createSpan({
        text:
          item.block.headingPath.join(" › ") ||
          (isNb
            ? `单元格 ${item.block.startLine + 1}`
            : `第 ${item.block.startLine + 1} 行`),
        cls: "blockmind-outline-heading",
      });
      topRow.createSpan({
        text: MASTERY_LABELS[activeBranch.mastery],
        cls: `blockmind-mastery-badge is-${activeBranch.mastery}`,
      });
      if (activeBranch.starred) {
        topRow.createSpan({ text: "★", cls: "blockmind-pill-star" });
      }
      if (item.isStale) {
        topRow.createSpan({ text: "已更新", cls: "blockmind-stale-badge" });
      }

      row.createDiv({
        text: item.block.cleanText.replace(/\s+/g, " ").slice(0, 72),
        cls: "blockmind-outline-excerpt",
      });

      const lastUser = [...activeBranch.messages]
        .reverse()
        .find((m) => m.role === "user");
      if (lastUser) {
        row.createDiv({
          text: `Q: ${lastUser.content.replace(/\s+/g, " ").slice(0, 68)}`,
          cls: "blockmind-outline-question",
        });
      }
    }

    if (visibleCount === 0 && attached.length > 0) {
      list.createDiv({
        text: "当前筛选条件下没有匹配的问答段落。",
        cls: "blockmind-sidebar-empty",
      });
    }

    if (orphaned.length > 0) {
      const orphanBox = container.createDiv({ cls: "blockmind-orphan-box" });
      orphanBox.createEl("h4", {
        text: `孤儿对话保护区 (${orphaned.length})`,
      });
      orphanBox.createEl("p", {
        text: "以下对话的原段落已被删改或丢失锚点，可点击重绑到当前编辑器光标所在段落：",
        cls: "blockmind-muted",
      });

      for (const orphan of orphaned) {
        const oRow = orphanBox.createDiv({ cls: "blockmind-orphan-item" });
        oRow.createDiv({
          text: orphan.blockExcerpt.slice(0, 80),
          cls: "blockmind-outline-excerpt",
        });
        const btnRow = oRow.createDiv({ cls: "blockmind-orphan-actions" });

        const openBtn = btnRow.createEl("button", {
          text: "在侧边栏查看",
          cls: "blockmind-mini-btn",
        });
        openBtn.onclick = () => this.threadManager.pinToSidebar(orphan.threadId);

        const rebindBtn = btnRow.createEl("button", {
          text: isNb ? "重绑到选中单元格" : "重绑到光标段落",
          cls: "blockmind-mini-btn mod-cta",
        });
        rebindBtn.onclick = async () => {
          if (isNb) {
            let nbLeaf: WorkspaceLeaf | null = null;
            this.app.workspace.iterateAllLeaves((l) => {
              if (nbLeaf) return;
              if (!isNotebookLeaf(l)) return;
              const lf = (l.view as { file?: unknown }).file;
              if (lf instanceof TFile && lf.path === activeFile.path) {
                nbLeaf = l;
              }
            });
            if (!nbLeaf) {
              new Notice("请先点击选中目标 Notebook 单元格后再重绑。");
              return;
            }
            const activeCell = await findActiveCellBlockInLeaf(
              this.app,
              nbLeaf
            );
            if (!activeCell) {
              new Notice("请先点击选中目标 Notebook 单元格后再重绑。");
              return;
            }
            await this.threadManager.rebindOrphanThread(
              orphan.threadId,
              activeFile,
              activeCell.block
            );
            return;
          }

          let targetView: MarkdownView | null = null;
          this.app.workspace.iterateAllLeaves((l) => {
            if (targetView) return;
            if (
              l.view instanceof MarkdownView &&
              l.view.file?.path === activeFile.path &&
              l.view.editor
            ) {
              targetView = l.view;
            }
          });
          if (!targetView) {
            new Notice("请先打开目标笔记并将其光标定位到目标段落后再点击重绑。");
            return;
          }
          const editorView = targetView as MarkdownView;
          const cursorLine = editorView.editor.getCursor().line;
          const blocks = parseDocumentBlocks(
            activeFile.path,
            editorView.editor.getValue()
          );
          const target = blocks.find(
            (b) => cursorLine >= b.startLine && cursorLine <= b.anchorLine
          );
          if (!target) {
            new Notice("请先将光标定位到目标笔记段落后再点击重绑。");
            return;
          }
          await this.threadManager.rebindOrphanThread(
            orphan.threadId,
            activeFile,
            target
          );
        };
      }
    }
  }

  private renderKnowledgeTab(container: HTMLElement): void {
    if (!this.knowledgeStore) {
      container.createDiv({
        text: "知识库尚未初始化。",
        cls: "blockmind-sidebar-empty",
      });
      return;
    }

    const settings = this.getSettings();
    const activePath = this.app.workspace.getActiveFile()?.path || "";
    const activeProject = activePath
      ? resolveProjectForPath(activePath, settings)
      : null;

    const projectOptions = new Map<string, string>();
    if (activeProject && !activePath.startsWith(settings.threadFolder)) {
      projectOptions.set(activeProject.id, activeProject.name);
    }
    for (const card of this.knowledgeStore.getAllCards()) {
      if (!projectOptions.has(card.projectId)) {
        const projName = card.sourcePath
          ? resolveProjectForPath(card.sourcePath, settings).name
          : card.projectId;
        projectOptions.set(card.projectId, projName || card.projectId);
      }
    }

    if (
      this.knowledgeProjectId !== "all" &&
      (!this.knowledgeProjectId || !projectOptions.has(this.knowledgeProjectId))
    ) {
      if (activeProject && projectOptions.has(activeProject.id)) {
        this.knowledgeProjectId = activeProject.id;
      } else {
        this.knowledgeProjectId =
          projectOptions.keys().next().value || "all";
      }
    }

    const selectedProjectId = this.knowledgeProjectId || "all";
    const getScopedCards = () =>
      selectedProjectId === "all"
        ? this.knowledgeStore!.getAllCards()
        : this.knowledgeStore!.getCardsForProject(selectedProjectId);

    const projectCards = getScopedCards();
    const weakCount = projectCards.filter(
      (c) => c.mastery === "learning" || c.mastery === "shaky"
    ).length;

    const topBar = container.createDiv({ cls: "blockmind-outline-toolbar" });
    const summarySpan = topBar.createSpan({
      text: `${
        selectedProjectId === "all"
          ? "全部项目"
          : projectOptions.get(selectedProjectId) || selectedProjectId
      } · ${projectCards.length} 张卡片 · ${weakCount} 项待巩固`,
      cls: "blockmind-muted",
    });

    const filterBox = container.createDiv({ cls: "blockmind-search-filters" });
    const searchInput = filterBox.createEl("input", {
      type: "search",
      placeholder: "搜索核心问题、结论、概念或代码符号...",
      cls: "blockmind-search-input",
    });
    searchInput.value = this.knowledgeQuery;

    const row2 = filterBox.createDiv({ cls: "blockmind-search-row" });
    const projectSelect = row2.createEl("select", { cls: "blockmind-select" });
    const allProjOpt = projectSelect.createEl("option", {
      value: "all",
      text: "全部项目",
    });
    if (selectedProjectId === "all") allProjOpt.selected = true;
    for (const [pid, pname] of projectOptions.entries()) {
      const opt = projectSelect.createEl("option", { value: pid, text: pname });
      if (selectedProjectId === pid) opt.selected = true;
    }

    const masterySelect = row2.createEl("select", { cls: "blockmind-select" });
    const allM = masterySelect.createEl("option", {
      value: "all",
      text: "全部掌握度",
    });
    if (this.knowledgeMastery === "all") allM.selected = true;
    (Object.keys(MASTERY_LABELS) as MasteryStatus[]).forEach((status) => {
      const opt = masterySelect.createEl("option", {
        value: status,
        text: MASTERY_LABELS[status],
      });
      if (this.knowledgeMastery === status) opt.selected = true;
    });

    const clearConceptBtn = row2.createEl("button", {
      text: this.knowledgeConceptFilter
        ? `概念: ${this.knowledgeConceptFilter} ×`
        : "按概念过滤",
      cls: this.knowledgeConceptFilter
        ? "blockmind-mini-btn is-active"
        : "blockmind-mini-btn",
    });
    clearConceptBtn.disabled = !this.knowledgeConceptFilter;

    const listHost = container.createDiv({ cls: "blockmind-search-results" });

    const renderList = () => {
      listHost.empty();
      const scopedCards =
        this.knowledgeProjectId === "all" || !this.knowledgeProjectId
          ? this.knowledgeStore!.getAllCards()
          : this.knowledgeStore!.getCardsForProject(this.knowledgeProjectId);
      const scopedWeak = scopedCards.filter(
        (c) => c.mastery === "learning" || c.mastery === "shaky"
      ).length;
      const scopeName =
        this.knowledgeProjectId === "all" || !this.knowledgeProjectId
          ? "全部项目"
          : projectOptions.get(this.knowledgeProjectId) ||
            this.knowledgeProjectId;
      summarySpan.setText(
        `${scopeName} · ${scopedCards.length} 张卡片 · ${scopedWeak} 项待巩固`
      );

      let items: KnowledgeCard[];
      const q = this.knowledgeQuery.trim();
      if (q || this.knowledgeConceptFilter) {
        if (this.knowledgeProjectId === "all" || !this.knowledgeProjectId) {
          const seen = new Map<string, { score: number; card: KnowledgeCard }>();
          for (const pid of projectOptions.keys()) {
            for (const r of this.knowledgeStore!.searchHybrid({
              projectId: pid,
              query: q || this.knowledgeConceptFilter,
              topK: 40,
              minScore: 0,
              weakCardBoost: 1.0,
              conceptFilter: this.knowledgeConceptFilter || undefined,
              masteryFilter: this.knowledgeMastery,
            })) {
              const prev = seen.get(r.card.cardId);
              if (!prev || r.score > prev.score) {
                seen.set(r.card.cardId, { score: r.score, card: r.card });
              }
            }
          }
          items = Array.from(seen.values())
            .sort((a, b) => b.score - a.score)
            .map((x) => x.card);
        } else {
          const recalled = this.knowledgeStore!.searchHybrid({
            projectId: this.knowledgeProjectId,
            query: q || this.knowledgeConceptFilter,
            topK: 40,
            minScore: 0,
            weakCardBoost: 1.0,
            conceptFilter: this.knowledgeConceptFilter || undefined,
            masteryFilter: this.knowledgeMastery,
          });
          items = recalled.map((r) => r.card);
        }
      } else {
        items = scopedCards.filter(
          (c) =>
            this.knowledgeMastery === "all" ||
            c.mastery === this.knowledgeMastery
        );
      }

      if (items.length === 0) {
        listHost.createDiv({
          text:
            scopedCards.length === 0
              ? "暂无蒸馏知识卡。在段落提问后会自动提炼入库，或在插件设置中批量蒸馏历史对话。"
              : "当前筛选条件下没有匹配的知识卡。",
          cls: "blockmind-sidebar-empty",
        });
        return;
      }

      const cardById = new Map(
        this.knowledgeStore!.getAllCards().map((c) => [c.cardId, c])
      );

      for (const card of items.slice(0, 60)) {
        const cardEl = listHost.createDiv({ cls: "blockmind-knowledge-card" });

        const top = cardEl.createDiv({ cls: "blockmind-outline-item-top" });
        top.createSpan({
          text: card.coreQuestion,
          cls: "blockmind-outline-heading",
        });
        top.createSpan({
          text: MASTERY_LABELS[card.mastery],
          cls: `blockmind-mastery-badge is-${card.mastery}`,
        });

        cardEl.createDiv({
          text: card.conciseAnswer,
          cls: "blockmind-knowledge-answer",
        });

        if (card.concepts.length > 0) {
          const tagsRow = cardEl.createDiv({ cls: "blockmind-concept-row" });
          for (const concept of card.concepts.slice(0, 6)) {
            const tag = tagsRow.createEl("button", {
              text: concept,
              cls:
                this.knowledgeConceptFilter === concept
                  ? "blockmind-concept-tag is-active"
                  : "blockmind-concept-tag",
            });
            tag.onclick = () => {
              this.knowledgeConceptFilter =
                this.knowledgeConceptFilter === concept ? "" : concept;
              clearConceptBtn.setText(
                this.knowledgeConceptFilter
                  ? `概念: ${this.knowledgeConceptFilter} ×`
                  : "按概念点选过滤"
              );
              clearConceptBtn.toggleClass(
                "is-active",
                Boolean(this.knowledgeConceptFilter)
              );
              clearConceptBtn.disabled = !this.knowledgeConceptFilter;
              renderList();
            };
          }
        }

        if (card.links.length > 0) {
          const linksBox = cardEl.createDiv({ cls: "blockmind-link-row" });
          for (const link of card.links.slice(0, 3)) {
            const target = cardById.get(link.targetCardId);
            if (!target) continue;
            const linkBtn = linksBox.createEl("button", {
              text: `${RELATION_LABELS[link.relation]}: ${target.coreQuestion.slice(0, 22)}`,
              cls: "blockmind-tiny-btn",
              attr: { title: link.reason || target.coreQuestion },
            });
            linkBtn.onclick = () => {
              this.knowledgeQuery = target.coreQuestion.slice(0, 24);
              this.knowledgeMastery = "all";
              this.knowledgeConceptFilter = "";
              masterySelect.value = "all";
              clearConceptBtn.setText("按概念过滤");
              clearConceptBtn.removeClass("is-active");
              clearConceptBtn.disabled = true;
              searchInput.value = this.knowledgeQuery;
              renderList();
            };
          }
        }

        const actions = cardEl.createDiv({ cls: "blockmind-knowledge-actions" });
        if (card.sourcePath && card.blockId) {
          const locBtn = actions.createEl("button", {
            text: "定位原段",
            cls: "blockmind-tiny-btn",
          });
          locBtn.onclick = () =>
            void this.threadManager.jumpToBlock(
              card.sourcePath!,
              card.blockId!,
              card.threadId
            );
        }

        const editBtn = actions.createEl("button", {
          text: "编辑",
          cls: "blockmind-tiny-btn",
        });
        editBtn.onclick = () => {
          new KnowledgeCardEditModal(this.app, card, async (updated) => {
            await this.threadManager.updateKnowledgeCard(updated);
          }).open();
        };

        const armed = this.deleteArmedCardId === card.cardId;
        const delBtn = actions.createEl("button", {
          text: armed ? "确认删除?" : "删除",
          cls: armed ? "blockmind-tiny-btn is-danger" : "blockmind-tiny-btn",
        });
        delBtn.onclick = () => {
          if (this.deleteArmedCardId === card.cardId) {
            this.deleteArmedCardId = null;
            if (this.deleteArmTimer) {
              clearTimeout(this.deleteArmTimer);
              this.deleteArmTimer = null;
            }
            void this.threadManager.deleteKnowledgeCard(card.cardId);
          } else {
            this.deleteArmedCardId = card.cardId;
            if (this.deleteArmTimer) clearTimeout(this.deleteArmTimer);
            this.deleteArmTimer = setTimeout(() => {
              this.deleteArmTimer = null;
              this.deleteArmedCardId = null;
              renderList();
            }, 3000);
            renderList();
          }
        };
      }
    };

    this.refreshKnowledgeListFn = renderList;

    searchInput.oninput = () => {
      this.knowledgeQuery = searchInput.value;
      if (this.knowledgeSearchTimer) clearTimeout(this.knowledgeSearchTimer);
      this.knowledgeSearchTimer = setTimeout(() => {
        this.knowledgeSearchTimer = null;
        renderList();
      }, 120);
    };
    projectSelect.onchange = () => {
      this.knowledgeProjectId = projectSelect.value;
      renderList();
    };
    masterySelect.onchange = () => {
      this.knowledgeMastery = masterySelect.value as MasteryStatus | "all";
      renderList();
    };
    clearConceptBtn.onclick = () => {
      this.knowledgeConceptFilter = "";
      clearConceptBtn.setText("按概念过滤");
      clearConceptBtn.removeClass("is-active");
      clearConceptBtn.disabled = true;
      renderList();
    };

    renderList();
  }

  private renderSearchTab(container: HTMLElement): void {
    const settings = this.getSettings();
    const activeFile = this.app.workspace.getActiveFile();
    const allThreads = this.sidecarStore.getAllThreads();
    const projectMap = new Map<string, string>();
    for (const t of allThreads) {
      if (!projectMap.has(t.projectId)) {
        const scope = resolveProjectForPath(t.sourcePath, settings);
        projectMap.set(t.projectId, scope.name || t.projectId);
      }
    }

    const filterBox = container.createDiv({ cls: "blockmind-search-filters" });
    const searchInput = filterBox.createEl("input", {
      type: "search",
      placeholder: "搜索提问、回答或原段落关键字...",
      cls: "blockmind-search-input",
    });
    searchInput.value = this.searchQuery;
    searchInput.oninput = () => {
      this.searchQuery = searchInput.value;
      renderResults();
    };

    const row2 = filterBox.createDiv({ cls: "blockmind-search-row" });

    const projSelect = row2.createEl("select", { cls: "blockmind-select" });
    const optAllProj = projSelect.createEl("option", {
      value: "all",
      text: "全部项目",
    });
    if (this.filterProjectId === "all") optAllProj.selected = true;
    for (const [pid, pname] of projectMap.entries()) {
      const opt = projSelect.createEl("option", { value: pid, text: pname });
      if (this.filterProjectId === pid) opt.selected = true;
    }
    projSelect.onchange = () => {
      this.filterProjectId = projSelect.value;
      renderResults();
    };

    const masterySelect = row2.createEl("select", { cls: "blockmind-select" });
    const optAllM = masterySelect.createEl("option", {
      value: "all",
      text: "全部掌握度",
    });
    if (this.filterMastery === "all") optAllM.selected = true;
    (Object.keys(MASTERY_LABELS) as MasteryStatus[]).forEach((status) => {
      const opt = masterySelect.createEl("option", {
        value: status,
        text: MASTERY_LABELS[status],
      });
      if (this.filterMastery === status) opt.selected = true;
    });
    masterySelect.onchange = () => {
      this.filterMastery = masterySelect.value as MasteryStatus | "all";
      renderResults();
    };

    const togglesRow = filterBox.createDiv({ cls: "blockmind-search-toggles" });
    const starToggle = togglesRow.createEl("button", {
      text: this.filterStarredOnly ? "★ 仅星标" : "☆ 仅看星标",
      cls: this.filterStarredOnly
        ? "blockmind-mini-btn is-active"
        : "blockmind-mini-btn",
    });
    starToggle.onclick = () => {
      this.filterStarredOnly = !this.filterStarredOnly;
      starToggle.setText(this.filterStarredOnly ? "★ 仅星标" : "☆ 仅看星标");
      starToggle.toggleClass("is-active", this.filterStarredOnly);
      renderResults();
    };

    if (activeFile) {
      const noteToggle = togglesRow.createEl("button", {
        text: this.filterCurrentNoteOnly ? "仅当前笔记" : "限定当前笔记",
        cls: this.filterCurrentNoteOnly
          ? "blockmind-mini-btn is-active"
          : "blockmind-mini-btn",
      });
      noteToggle.onclick = () => {
        this.filterCurrentNoteOnly = !this.filterCurrentNoteOnly;
        noteToggle.setText(
          this.filterCurrentNoteOnly ? "仅当前笔记" : "限定当前笔记"
        );
        noteToggle.toggleClass("is-active", this.filterCurrentNoteOnly);
        renderResults();
      };
    }

    const resultsHost = container.createDiv({ cls: "blockmind-search-results" });

    const renderResults = () => {
      resultsHost.empty();
      const matched: ThreadDocument[] = this.sidecarStore.searchThreads(
        this.searchQuery,
        {
          projectId:
            this.filterProjectId === "all" ? undefined : this.filterProjectId,
          sourcePath:
            this.filterCurrentNoteOnly && activeFile
              ? activeFile.path
              : undefined,
          mastery: this.filterMastery,
          starredOnly: this.filterStarredOnly,
        }
      );

      if (matched.length === 0) {
        resultsHost.createDiv({
          text: "没有匹配的问答记录。",
          cls: "blockmind-sidebar-empty",
        });
        return;
      }

      for (const t of matched.slice(0, 80)) {
        const card = resultsHost.createDiv({ cls: "blockmind-outline-item" });
        card.onclick = () =>
          void this.threadManager.jumpToBlock(
            t.sourcePath,
            t.blockId,
            t.threadId
          );

        const top = card.createDiv({ cls: "blockmind-outline-item-top" });
        top.createSpan({
          text: t.sourcePath,
          cls: "blockmind-outline-heading",
        });
        top.createSpan({
          text: MASTERY_LABELS[t.mastery],
          cls: `blockmind-mastery-badge is-${t.mastery}`,
        });
        if (t.starred) {
          top.createSpan({ text: "★", cls: "blockmind-pill-star" });
        }

        card.createDiv({
          text: t.blockExcerpt.replace(/\s+/g, " ").slice(0, 75),
          cls: "blockmind-outline-excerpt",
        });

        const q = [...t.messages].reverse().find((m) => m.role === "user");
        if (q) {
          card.createDiv({
            text: `Q: ${q.content.replace(/\s+/g, " ").slice(0, 75)}`,
            cls: "blockmind-outline-question",
          });
        }
      }
    };

    renderResults();
  }
}

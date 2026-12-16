import { ItemView, MarkdownView, Notice, TFile, WorkspaceLeaf } from "obsidian";
import { resolveThreadsForDocument } from "../anchor/blockAnchorEngine";
import { ThreadManager } from "../core/threadManager";
import { findActiveCellBlockInLeaf, isNotebookLeaf } from "../editor/notebookExtension";
import { resolveProjectForPath } from "../memory/projectResolver";
import {
  isNotebookPath,
  isSupportedStudyFile,
  parseDocumentBlocks,
} from "../notebook/notebookParser";
import { SidecarStore } from "../storage/sidecarStore";
import type {
  MasteryStatus,
  ParsedBlock,
  PluginSettings,
  ThreadDocument,
} from "../types/models";
import { ThreadCardView } from "./threadCardComponent";

export const VIEW_TYPE_BLOCKMIND_SIDEBAR = "blockmind-sidebar";

type SidebarTab = "pinned" | "outline" | "search";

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
  private pinnedCardView: ThreadCardView | null = null;
  private pinnedThreadIdSnapshot: string | null = null;
  private renderSeq = 0;
  private unsubs: Array<() => void> = [];

  constructor(
    leaf: WorkspaceLeaf,
    private threadManager: ThreadManager,
    private sidecarStore: SidecarStore,
    private getSettings: () => PluginSettings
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
        if (
          payload?.threadId &&
          this.threadManager.pinnedThreadId === payload.threadId
        ) {
          this.activeTab = "pinned";
        }
        if (
          this.activeTab === "pinned" &&
          this.pinnedCardView &&
          this.threadManager.pinnedThreadId === this.pinnedThreadIdSnapshot
        ) {
          return;
        }
        void this.render();
      })
    );

    this.registerEvent(
      this.app.workspace.on("active-leaf-change", () => {
        if (this.activeTab === "outline" || this.filterCurrentNoteOnly) {
          void this.render();
        }
      })
    );

    await this.render();
  }

  async onClose(): Promise<void> {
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
    this.disposePinnedCard();
    const container = this.contentEl;
    container.empty();
    container.addClass("blockmind-sidebar");

    // Top Tabs
    const tabBar = container.createDiv({ cls: "blockmind-sidebar-tabs" });
    const tabs: Array<{ id: SidebarTab; label: string }> = [
      { id: "pinned", label: "当前对话" },
      { id: "outline", label: "本篇问答" },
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
      text: `📍 ${thread.sourcePath} (跳回原段)`,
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
        text: `⚠️ 孤儿对话保护区 (${orphaned.length})`,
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

          const view = this.app.workspace.getActiveViewOfType(MarkdownView);
          if (!view || view.file?.path !== activeFile.path || !view.editor) {
            new Notice("请先将光标定位到目标笔记段落后再点击重绑。");
            return;
          }
          const cursorLine = view.editor.getCursor().line;
          const blocks = parseDocumentBlocks(activeFile.path, view.editor.getValue());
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
      text: this.filterStarredOnly ? "★ 仅星标 ✓" : "☆ 仅看星标",
      cls: this.filterStarredOnly
        ? "blockmind-mini-btn is-active"
        : "blockmind-mini-btn",
    });
    starToggle.onclick = () => {
      this.filterStarredOnly = !this.filterStarredOnly;
      starToggle.setText(this.filterStarredOnly ? "★ 仅星标 ✓" : "☆ 仅看星标");
      starToggle.toggleClass("is-active", this.filterStarredOnly);
      renderResults();
    };

    if (activeFile) {
      const noteToggle = togglesRow.createEl("button", {
        text: this.filterCurrentNoteOnly ? "仅当前笔记 ✓" : "限定当前笔记",
        cls: this.filterCurrentNoteOnly
          ? "blockmind-mini-btn is-active"
          : "blockmind-mini-btn",
      });
      noteToggle.onclick = () => {
        this.filterCurrentNoteOnly = !this.filterCurrentNoteOnly;
        noteToggle.setText(
          this.filterCurrentNoteOnly ? "仅当前笔记 ✓" : "限定当前笔记"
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

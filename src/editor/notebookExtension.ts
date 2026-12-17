import { App, EventRef, TFile, WorkspaceLeaf } from "obsidian";
import { resolveThreadsForDocument } from "../anchor/blockAnchorEngine";
import { ThreadManager, getEphemeralBlockKey } from "../core/threadManager";
import { isExcludedProjectPath } from "../memory/projectResolver";
import {
  isNotebookPath,
  parseNotebookBlocks,
  sanitizeCellAnchorId,
} from "../notebook/notebookParser";
import type {
  ParsedBlock,
  PluginSettings,
  ResolvedBlockAnchor,
} from "../types/models";
import { ThreadCardView } from "../ui/threadCardComponent";

interface MountedCellWidget {
  host: HTMLElement;
  card: ThreadCardView;
  sig: string;
}

interface MountedNotebookLeaf {
  leaf: WorkspaceLeaf;
  filePath: string;
  renderSeq: number;
  observer: MutationObserver;
  observedCellList: HTMLElement | null;
  mountedCells: Map<HTMLElement, MountedCellWidget>;
  addBarEl: HTMLElement | null;
  hoveredCellEl: HTMLElement | null;
  blockByCellEl: WeakMap<HTMLElement, ParsedBlock>;
  syncTimer: ReturnType<typeof setTimeout> | null;
  cleanupEvents: Array<() => void>;
}

function getFileFromLeaf(leaf: WorkspaceLeaf): TFile | null {
  const view = leaf.view as { file?: unknown };
  if (view?.file instanceof TFile) {
    return view.file;
  }
  return null;
}

export function isNotebookLeaf(leaf: WorkspaceLeaf): boolean {
  const viewType = leaf.view?.getViewType?.();
  if (viewType === "native-ipynb") return true;
  const file = getFileFromLeaf(leaf);
  return Boolean(
    file &&
      isNotebookPath(file.path) &&
      leaf.view.containerEl?.querySelector(".ipynb-cell-list")
  );
}

/**
 * Resolves the currently selected (or first) Notebook cell as a `ParsedBlock`
 * for command palette shortcuts.
 */
export async function findActiveCellBlockInLeaf(
  app: App,
  leaf: WorkspaceLeaf
): Promise<{ filePath: string; block: ParsedBlock } | null> {
  const file = getFileFromLeaf(leaf);
  if (!file || !isNotebookPath(file.path)) return null;

  const raw = await app.vault.cachedRead(file);
  const blocks = parseNotebookBlocks(raw);
  if (blocks.length === 0) return null;

  const byIdx = new Map<number, ParsedBlock>();
  for (const b of blocks) byIdx.set(b.startLine, b);

  const cellList = leaf.view.containerEl.querySelector(".ipynb-cell-list");
  if (!cellList) {
    return { filePath: file.path, block: blocks[0] };
  }

  const cells = Array.from(
    cellList.querySelectorAll(":scope > .ipynb-cell")
  ) as HTMLElement[];
  const selected =
    cells.find((c) => c.classList.contains("is-selected")) ||
    cells.find((c) => c.contains(document.activeElement)) ||
    cells[0];

  if (!selected) {
    return { filePath: file.path, block: blocks[0] };
  }

  const rawCid = selected.dataset.cellId;
  const anchorId = rawCid ? sanitizeCellAnchorId(rawCid) : "";
  const idx = cells.indexOf(selected);
  const matched =
    (anchorId ? blocks.find((b) => b.blockId === anchorId) : undefined) ||
    byIdx.get(idx) ||
    blocks[0];

  return { filePath: file.path, block: matched };
}

/**
 * Integrates BlockMind into Obsidian's `jupyter-notebook` (`native-ipynb`) view:
 * - Reconciles per-cell `ThreadCardView` hosts non-destructively (zero flicker/draft loss);
 * - Matches cells strictly by cell ID or nbformat cell index (immune to empty cells);
 * - Shows a single zero-overhead `+ Chat` pill on the hovered cell.
 */
export class NotebookViewBridge {
  private mounted = new Map<WorkspaceLeaf, MountedNotebookLeaf>();
  private eventRefs: EventRef[] = [];
  private unsubs: Array<() => void> = [];
  private refreshRaf: number | null = null;

  constructor(
    private app: App,
    private threadManager: ThreadManager,
    private getSettings: () => PluginSettings
  ) {}

  start(): void {
    this.eventRefs.push(
      this.app.workspace.on("active-leaf-change", () => this.scheduleSyncAll()),
      this.app.workspace.on("layout-change", () => this.scheduleSyncAll())
    );
    this.unsubs.push(
      this.threadManager.on("threads-changed", (payload) => {
        const src = payload?.sourcePath as string | undefined;
        this.syncMatchingLeaves(src);
      }),
      this.threadManager.on("ui-state-changed", (payload) => {
        const src = payload?.sourcePath as string | undefined;
        this.syncMatchingLeaves(src);
      })
    );
    this.syncAllLeaves();
  }

  destroy(): void {
    if (this.refreshRaf !== null) {
      window.cancelAnimationFrame(this.refreshRaf);
      this.refreshRaf = null;
    }
    for (const ref of this.eventRefs) {
      this.app.workspace.offref(ref);
    }
    this.eventRefs = [];
    for (const u of this.unsubs) u();
    this.unsubs = [];

    for (const leaf of Array.from(this.mounted.keys())) {
      this.unmountLeaf(leaf);
    }
  }

  private scheduleSyncAll(): void {
    if (this.refreshRaf !== null) return;
    this.refreshRaf = window.requestAnimationFrame(() => {
      this.refreshRaf = null;
      this.syncAllLeaves();
    });
  }

  private syncMatchingLeaves(sourcePath?: string): void {
    for (const [leaf, entry] of this.mounted.entries()) {
      if (!sourcePath || entry.filePath === sourcePath) {
        this.scheduleLeafRender(leaf);
      }
    }
  }

  private syncAllLeaves(): void {
    const activeLeaves = new Set<WorkspaceLeaf>();
    const settings = this.getSettings();

    this.app.workspace.iterateAllLeaves((leaf) => {
      if (!isNotebookLeaf(leaf)) return;
      const file = getFileFromLeaf(leaf);
      if (!file || !isNotebookPath(file.path)) return;
      if (isExcludedProjectPath(file.path, settings)) return;
      activeLeaves.add(leaf);

      const existing = this.mounted.get(leaf);
      if (existing && existing.filePath === file.path) {
        this.scheduleLeafRender(leaf);
        return;
      }
      if (existing) {
        this.unmountLeaf(leaf);
      }
      this.mountLeaf(leaf, file.path);
    });

    for (const leaf of Array.from(this.mounted.keys())) {
      if (!activeLeaves.has(leaf)) {
        this.unmountLeaf(leaf);
      }
    }
  }

  private bindDelegatedCellHover(
    entry: MountedNotebookLeaf,
    cellList: HTMLElement
  ): void {
    for (const fn of entry.cleanupEvents) fn();
    entry.cleanupEvents = [];

    const activateCell = (target: HTMLElement | null) => {
      if (!target) return;
      if (
        target.closest(".blockmind-nb-host") ||
        target.closest(".blockmind-nb-add-bar")
      ) {
        return;
      }
      const cellEl = target.closest(".ipynb-cell") as HTMLElement | null;
      if (cellEl && entry.hoveredCellEl !== cellEl) {
        entry.hoveredCellEl = cellEl;
        this.placeHoverAddBar(entry, cellEl);
      }
    };

    const onMouseOver = (e: MouseEvent) => {
      activateCell(e.target as HTMLElement | null);
    };

    const onClickOrFocus = (e: Event) => {
      activateCell(e.target as HTMLElement | null);
    };

    const onMouseLeave = () => {
      entry.hoveredCellEl = null;
      entry.addBarEl?.remove();
      entry.addBarEl = null;
    };

    cellList.addEventListener("mouseover", onMouseOver);
    cellList.addEventListener("click", onClickOrFocus);
    cellList.addEventListener("focusin", onClickOrFocus);
    cellList.addEventListener("mouseleave", onMouseLeave);
    entry.cleanupEvents.push(() => {
      cellList.removeEventListener("mouseover", onMouseOver);
      cellList.removeEventListener("click", onClickOrFocus);
      cellList.removeEventListener("focusin", onClickOrFocus);
      cellList.removeEventListener("mouseleave", onMouseLeave);
    });
  }

  private ensureCellListObserver(
    entry: MountedNotebookLeaf,
    container: HTMLElement
  ): HTMLElement | null {
    const listNow = container.querySelector(
      ".ipynb-cell-list"
    ) as HTMLElement | null;

    if (listNow && entry.observedCellList !== listNow) {
      entry.observer.disconnect();
      // Keep observing container lightly so rebuilding .ipynb-cell-list is always detected
      entry.observer.observe(container, { childList: true, subtree: true });
      entry.observedCellList = listNow;
      this.bindDelegatedCellHover(entry, listNow);
    } else if (!listNow && entry.observedCellList !== null) {
      entry.observer.disconnect();
      entry.observer.observe(container, { childList: true, subtree: true });
      entry.observedCellList = null;
      for (const fn of entry.cleanupEvents) fn();
      entry.cleanupEvents = [];
    }

    return listNow;
  }

  private mountLeaf(leaf: WorkspaceLeaf, filePath: string): void {
    const container = leaf.view.containerEl;
    const cellList = container.querySelector(
      ".ipynb-cell-list"
    ) as HTMLElement | null;

    const entry: MountedNotebookLeaf = {
      leaf,
      filePath,
      renderSeq: 0,
      observer: new MutationObserver((mutations) => {
        // Ignore mutations inside BlockMind's own injected DOM nodes
        const relevant = mutations.some((m) => {
          const target = m.target as HTMLElement | null;
          if (!target) return false;
          if (
            target.closest?.(".blockmind-nb-host") ||
            target.closest?.(".blockmind-nb-add-bar")
          ) {
            return false;
          }
          for (const node of Array.from(m.addedNodes)) {
            if (
              node instanceof HTMLElement &&
              (node.classList.contains("blockmind-nb-host") ||
                node.classList.contains("blockmind-nb-add-bar"))
            ) {
              return false;
            }
          }
          for (const node of Array.from(m.removedNodes)) {
            if (
              node instanceof HTMLElement &&
              (node.classList.contains("blockmind-nb-host") ||
                node.classList.contains("blockmind-nb-add-bar"))
            ) {
              return false;
            }
          }
          return true;
        });
        if (!relevant) return;

        this.ensureCellListObserver(entry, container);
        this.scheduleLeafRender(leaf);
      }),
      observedCellList: cellList,
      mountedCells: new Map(),
      addBarEl: null,
      hoveredCellEl: null,
      blockByCellEl: new WeakMap(),
      syncTimer: null,
      cleanupEvents: [],
    };

    if (cellList) {
      entry.observer.observe(container, { childList: true, subtree: true });
      this.bindDelegatedCellHover(entry, cellList);
    } else {
      entry.observer.observe(container, { childList: true, subtree: true });
    }

    this.mounted.set(leaf, entry);
    this.scheduleLeafRender(leaf);
  }

  private unmountLeaf(leaf: WorkspaceLeaf): void {
    const entry = this.mounted.get(leaf);
    if (!entry) return;
    if (entry.syncTimer) {
      clearTimeout(entry.syncTimer);
      entry.syncTimer = null;
    }
    entry.observer.disconnect();
    entry.observedCellList = null;
    for (const fn of entry.cleanupEvents) fn();
    this.disposeAllEntryCards(entry);
    entry.addBarEl?.remove();
    entry.addBarEl = null;
    this.mounted.delete(leaf);
  }

  private disposeAllEntryCards(entry: MountedNotebookLeaf): void {
    for (const mounted of entry.mountedCells.values()) {
      mounted.card.unload();
      mounted.host.remove();
    }
    entry.mountedCells.clear();
  }

  private scheduleLeafRender(leaf: WorkspaceLeaf): void {
    const entry = this.mounted.get(leaf);
    if (!entry) return;
    if (entry.syncTimer) {
      clearTimeout(entry.syncTimer);
    }
    entry.syncTimer = setTimeout(() => {
      entry.syncTimer = null;
      void this.renderLeaf(leaf);
    }, 60);
  }

  private placeHoverAddBar(
    entry: MountedNotebookLeaf,
    cellEl: HTMLElement
  ): void {
    if (cellEl.querySelector(":scope > .blockmind-nb-host")) {
      entry.addBarEl?.remove();
      entry.addBarEl = null;
      return;
    }
    const block = entry.blockByCellEl.get(cellEl);
    if (!block) {
      entry.addBarEl?.remove();
      entry.addBarEl = null;
      return;
    }

    if (!entry.addBarEl) {
      const bar = document.createElement("div");
      bar.className = "blockmind-nb-add-bar blockmind-add-bar";

      const btn = document.createElement("button");
      btn.className = "blockmind-add-btn";
      btn.type = "button";
      btn.title = "在该单元格下方添加独立 AI 对话";
      btn.innerHTML = `<span class="blockmind-add-plus">+</span><span>Chat</span>`;
      btn.addEventListener("mousedown", (e) => {
        e.preventDefault();
        e.stopPropagation();
      });
      btn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        const currentCell = bar.closest(".ipynb-cell") as HTMLElement | null;
        const currentBlock = currentCell
          ? entry.blockByCellEl.get(currentCell)
          : undefined;
        if (!currentBlock) return;
        const selection = window.getSelection()?.toString().trim() || "";
        this.threadManager.openEphemeralComposer(entry.filePath, currentBlock, {
          initialQuote:
            selection && selection.length <= 1200 ? selection : undefined,
        });
      });

      bar.appendChild(btn);
      entry.addBarEl = bar;
    }

    cellEl.appendChild(entry.addBarEl);
  }

  private async renderLeaf(leaf: WorkspaceLeaf): Promise<void> {
    const entry = this.mounted.get(leaf);
    if (!entry) return;
    const seq = ++entry.renderSeq;

    const file = getFileFromLeaf(leaf);
    if (!file || file.path !== entry.filePath) return;

    const cellList = this.ensureCellListObserver(entry, leaf.view.containerEl);
    if (!cellList) {
      this.disposeAllEntryCards(entry);
      entry.addBarEl?.remove();
      entry.addBarEl = null;
      entry.hoveredCellEl = null;
      return;
    }

    const raw = await this.app.vault.cachedRead(file);
    if (this.mounted.get(leaf) !== entry || entry.renderSeq !== seq) return;

    const threads = this.threadManager.getThreadsForSource(file.path);
    const { blocks, attached } = resolveThreadsForDocument(
      raw,
      threads,
      file.path
    );

    const attachedById = new Map<string, ResolvedBlockAnchor>();
    const attachedByIndex = new Map<number, ResolvedBlockAnchor>();
    for (const a of attached) {
      if (a.block.blockId) attachedById.set(a.block.blockId, a);
      attachedByIndex.set(a.block.startLine, a);
    }

    const blockById = new Map<string, ParsedBlock>();
    const blockByCellIdx = new Map<number, ParsedBlock>();
    for (const b of blocks) {
      if (b.blockId) blockById.set(b.blockId, b);
      blockByCellIdx.set(b.startLine, b);
    }

    const ephemeral =
      this.threadManager.ephemeralComposer?.sourcePath === file.path
        ? this.threadManager.ephemeralComposer
        : null;

    const cellEls = Array.from(
      cellList.querySelectorAll(":scope > .ipynb-cell")
    ) as HTMLElement[];

    const stillActiveCells = new Set<HTMLElement>();

    cellEls.forEach((cellEl, idx) => {
      const rawCid = cellEl.dataset.cellId;
      const anchorId = rawCid ? sanitizeCellAnchorId(rawCid) : "";
      const matchedBlock =
        (anchorId ? blockById.get(anchorId) : undefined) ||
        blockByCellIdx.get(idx);

      if (!matchedBlock) return;
      entry.blockByCellEl.set(cellEl, matchedBlock);

      const resolvedAnchor =
        (matchedBlock.blockId
          ? attachedById.get(matchedBlock.blockId)
          : undefined) || attachedByIndex.get(matchedBlock.startLine);

      const isEph = Boolean(
        ephemeral && getEphemeralBlockKey(matchedBlock) === ephemeral.blockKey
      );

      if (!resolvedAnchor && !isEph) {
        return;
      }

      stillActiveCells.add(cellEl);

      const sig = resolvedAnchor
        ? `persisted#${matchedBlock.blockId || matchedBlock.startLine}#${resolvedAnchor.threads.map((t) => t.threadId).join(",")}`
        : `ephemeral#${ephemeral!.blockKey}#${ephemeral!.forkParent?.threadId || ""}#${ephemeral!.nonce}`;

      const existing = entry.mountedCells.get(cellEl);
      if (existing && existing.sig === sig && existing.host.isConnected) {
        existing.card.updateAnchorMetadata(
          matchedBlock,
          Boolean(resolvedAnchor?.isStale),
          Boolean(resolvedAnchor?.recoveredByFingerprint)
        );
        return;
      }

      if (existing) {
        existing.card.unload();
        existing.host.remove();
        entry.mountedCells.delete(cellEl);
      }

      const host = document.createElement("div");
      host.className = "blockmind-nb-host";
      cellEl.appendChild(host);

      const card = new ThreadCardView(
        this.app,
        host,
        this.threadManager,
        this.getSettings,
        {
          sourcePath: file.path,
          block: matchedBlock,
          threads: resolvedAnchor ? resolvedAnchor.threads : [],
          isStale: resolvedAnchor?.isStale,
          recoveredByFingerprint: resolvedAnchor?.recoveredByFingerprint,
          ephemeral: isEph ? ephemeral || undefined : undefined,
        }
      );
      card.load();
      entry.mountedCells.set(cellEl, { host, card, sig });
    });

    // Unmount stale/disconnected cell hosts cleanly
    for (const [cellEl, mounted] of Array.from(entry.mountedCells.entries())) {
      if (!cellEl.isConnected || !stillActiveCells.has(cellEl)) {
        mounted.card.unload();
        mounted.host.remove();
        entry.mountedCells.delete(cellEl);
      }
    }

    if (entry.hoveredCellEl && cellList.contains(entry.hoveredCellEl)) {
      this.placeHoverAddBar(entry, entry.hoveredCellEl);
    }
  }
}

import {
  App,
  MarkdownPostProcessorContext,
  MarkdownRenderChild,
  TFile,
} from "obsidian";
import { resolveThreadsForDocument } from "../anchor/blockAnchorEngine";
import { normalizeForFingerprint } from "../anchor/blockParser";
import { ThreadManager, getEphemeralBlockKey } from "../core/threadManager";
import { isExcludedProjectPath } from "../memory/projectResolver";
import type {
  ParsedBlock,
  PluginSettings,
  ResolvedBlockAnchor,
} from "../types/models";
import { ThreadCardView } from "../ui/threadCardComponent";

interface CachedDocText {
  mtime: number;
  text: string;
}

interface MountedSlot {
  sig: string;
  host?: HTMLElement;
  card?: ThreadCardView;
  hoverCleanup?: () => void;
  marker?: HTMLElement;
}

class ReadingBlockChild extends MarkdownRenderChild {
  private slots = new Map<number, MountedSlot>();
  private unsubs: Array<() => void> = [];
  private mountSeq = 0;
  private disposed = false;

  constructor(
    containerEl: HTMLElement,
    private app: App,
    private threadManager: ThreadManager,
    private getSettings: () => PluginSettings,
    private sourcePath: string,
    private lineStart: number,
    private lineEnd: number,
    private sectionText: string,
    private docTextCache: Map<string, CachedDocText>
  ) {
    super(containerEl);
  }

  onload(): void {
    void this.mountAll();
    this.unsubs.push(
      this.threadManager.on("threads-changed", (payload) => {
        if (!payload?.sourcePath || payload.sourcePath === this.sourcePath) {
          void this.mountAll();
        }
      }),
      this.threadManager.on("ui-state-changed", (payload) => {
        if (!payload?.sourcePath || payload.sourcePath === this.sourcePath) {
          void this.mountAll();
        }
      })
    );
  }

  onunload(): void {
    this.disposed = true;
    ++this.mountSeq;
    for (const u of this.unsubs) u();
    this.unsubs = [];
    this.disposeAllSlots();
  }

  private disposeSlot(slot: MountedSlot): void {
    slot.hoverCleanup?.();
    slot.card?.unload();
    slot.host?.remove();
    slot.marker?.remove();
  }

  private disposeAllSlots(): void {
    for (const slot of this.slots.values()) {
      this.disposeSlot(slot);
    }
    this.slots.clear();
  }

  private createCardHost(
    anchorEl: HTMLElement,
    block: ParsedBlock,
    attached?: ResolvedBlockAnchor,
    isEphemeral = false
  ): { host: HTMLElement; card: ThreadCardView } {
    const host = document.createElement("div");
    host.className = "blockmind-rv-host";
    if (anchorEl === this.containerEl) {
      this.containerEl.appendChild(host);
    } else {
      anchorEl.insertAdjacentElement("afterend", host);
    }

    const card = new ThreadCardView(
      this.app,
      host,
      this.threadManager,
      this.getSettings,
      {
        sourcePath: this.sourcePath,
        block,
        threads: attached ? attached.threads : [],
        isStale: attached?.isStale,
        recoveredByFingerprint: attached?.recoveredByFingerprint,
        ephemeral: isEphemeral
          ? this.threadManager.ephemeralComposer || undefined
          : undefined,
      }
    );
    card.load();
    return { host, card };
  }

  private attachHoverTrigger(
    hoverTargetEl: HTMLElement,
    insertAfterEl: HTMLElement,
    block: ParsedBlock,
    isListItem = false
  ): () => void {
    let hoverWrap: HTMLElement | null = null;
    let hideTimer: ReturnType<typeof setTimeout> | null = null;

    const clearHide = () => {
      if (hideTimer) {
        clearTimeout(hideTimer);
        hideTimer = null;
      }
    };

    const show = () => {
      clearHide();
      if (hoverWrap) return;
      hoverWrap = document.createElement("div");
      hoverWrap.className = "blockmind-rv-add-wrap blockmind-add-bar";

      const btn = document.createElement("button");
      btn.className = "blockmind-add-btn";
      btn.type = "button";
      btn.innerHTML = `<span class="blockmind-add-plus">+</span><span>Chat</span>`;
      btn.addEventListener("mousedown", (e) => {
        e.preventDefault();
        e.stopPropagation();
      });
      btn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        const selection = window.getSelection()?.toString().trim() || "";
        this.threadManager.openEphemeralComposer(this.sourcePath, block, {
          initialQuote:
            selection && selection.length <= 1200 ? selection : undefined,
        });
      });

      hoverWrap.appendChild(btn);
      hoverWrap.addEventListener("mouseenter", clearHide);
      hoverWrap.addEventListener("mouseleave", scheduleHide);

      if (insertAfterEl === this.containerEl) {
        this.containerEl.appendChild(hoverWrap);
      } else {
        insertAfterEl.insertAdjacentElement("afterend", hoverWrap);
      }
    };

    const scheduleHide = () => {
      clearHide();
      hideTimer = setTimeout(() => {
        hoverWrap?.remove();
        hoverWrap = null;
      }, 180);
    };

    if (isListItem) {
      const onOver = (e: MouseEvent) => {
        const innerLi = (e.target as HTMLElement | null)?.closest("li");
        if (innerLi === hoverTargetEl) {
          show();
        } else {
          scheduleHide();
        }
      };
      const onOut = (e: MouseEvent) => {
        const related = e.relatedTarget as Node | null;
        if (related && hoverWrap?.contains(related)) return;
        const relatedLi = (related as HTMLElement | null)?.closest?.("li");
        if (relatedLi !== hoverTargetEl) {
          scheduleHide();
        }
      };
      hoverTargetEl.addEventListener("mouseover", onOver);
      hoverTargetEl.addEventListener("mouseout", onOut);
      return () => {
        hoverTargetEl.removeEventListener("mouseover", onOver);
        hoverTargetEl.removeEventListener("mouseout", onOut);
        clearHide();
        hoverWrap?.remove();
        hoverWrap = null;
      };
    }

    hoverTargetEl.addEventListener("mouseenter", show);
    hoverTargetEl.addEventListener("mouseleave", scheduleHide);

    return () => {
      hoverTargetEl.removeEventListener("mouseenter", show);
      hoverTargetEl.removeEventListener("mouseleave", scheduleHide);
      clearHide();
      hoverWrap?.remove();
      hoverWrap = null;
    };
  }

  private async resolveLatestDocText(): Promise<string> {
    const file = this.app.vault.getAbstractFileByPath(this.sourcePath);
    if (!(file instanceof TFile)) return this.sectionText;
    const cached = this.docTextCache.get(this.sourcePath);
    if (cached && cached.mtime === file.stat.mtime) {
      return cached.text;
    }
    const text = await this.app.vault.cachedRead(file);
    this.docTextCache.set(this.sourcePath, { mtime: file.stat.mtime, text });
    return text;
  }

  private async mountAll(): Promise<void> {
    const seq = ++this.mountSeq;
    const docText = await this.resolveLatestDocText();
    if (this.disposed || seq !== this.mountSeq || !this.containerEl.isConnected) {
      return;
    }

    const threads = this.threadManager.getThreadsForSource(this.sourcePath);
    const { blocks, attached } = resolveThreadsForDocument(
      docText,
      threads,
      this.sourcePath
    );

    const blocksInRange = blocks.filter(
      (b) => b.startLine >= this.lineStart && b.endLine <= this.lineEnd
    );
    if (blocksInRange.length === 0) {
      if (this.slots.size > 0) this.disposeAllSlots();
      return;
    }

    const attachedByStart = new Map<number, ResolvedBlockAnchor>();
    for (const a of attached) {
      attachedByStart.set(a.block.startLine, a);
    }

    const ephemeral =
      this.threadManager.ephemeralComposer?.sourcePath === this.sourcePath
        ? this.threadManager.ephemeralComposer
        : null;

    const buildSlotSig = (
      b: ParsedBlock,
      a?: ResolvedBlockAnchor,
      isEph?: boolean
    ): string => {
      if (!a && !isEph) return `hover:${b.blockId || ""}`;
      return `${a ? a.threads.map((t) => `${t.threadId}:${t.updatedAt}`).join(",") : ""}:${
        isEph
          ? `${ephemeral!.blockKey}#${ephemeral!.forkParent?.threadId || ""}#${ephemeral!.nonce}`
          : ""
      }:${b.blockId || ""}:${a?.isStale ? 1 : 0}`;
    };

    const nextActiveKeys = new Set<number>();

    const listItems = Array.from(
      this.containerEl.querySelectorAll("li")
    ) as HTMLElement[];
    const listBlocks = blocksInRange.filter((b) => b.type === "list-item");

    if (listItems.length > 0 && listBlocks.length > 0) {
      const usedStarts = new Set<number>();

      for (const li of listItems) {
        const clone = li.cloneNode(true) as HTMLElement;
        clone.querySelectorAll("ul, ol").forEach((sub) => sub.remove());
        const liNorm = normalizeForFingerprint(clone.textContent || "");

        const matched =
          listBlocks.find(
            (b) =>
              !usedStarts.has(b.startLine) &&
              (b.fingerprint === liNorm ||
                (liNorm.length > 8 &&
                  b.fingerprint.startsWith(liNorm.slice(0, 16))))
          ) || listBlocks.find((b) => !usedStarts.has(b.startLine));

        if (!matched) continue;
        usedStarts.add(matched.startLine);
        nextActiveKeys.add(matched.startLine);

        const existingAttached = attachedByStart.get(matched.startLine);
        const isEph = Boolean(
          ephemeral && getEphemeralBlockKey(matched) === ephemeral.blockKey
        );
        const sig = buildSlotSig(matched, existingAttached, isEph);
        const prevSlot = this.slots.get(matched.startLine);
        if (prevSlot && prevSlot.sig === sig) {
          continue;
        }
        if (prevSlot) {
          this.disposeSlot(prevSlot);
          this.slots.delete(matched.startLine);
        }

        const subList = li.querySelector(":scope > ul, :scope > ol");
        const mountTarget = document.createElement("span");
        mountTarget.className = "blockmind-rv-anchor-marker";
        if (subList) {
          li.insertBefore(mountTarget, subList);
        } else {
          li.appendChild(mountTarget);
        }

        if (existingAttached || isEph) {
          const { host, card } = this.createCardHost(
            mountTarget,
            matched,
            existingAttached,
            isEph
          );
          this.slots.set(matched.startLine, {
            sig,
            host,
            card,
            marker: mountTarget,
          });
        } else {
          const hoverCleanup = this.attachHoverTrigger(
            li,
            mountTarget,
            matched,
            true
          );
          this.slots.set(matched.startLine, {
            sig,
            hoverCleanup,
            marker: mountTarget,
          });
        }
      }
    } else {
      const targetEl =
        (this.containerEl.firstElementChild as HTMLElement | null) ||
        this.containerEl;

      let prevInsertAfter: HTMLElement = targetEl;
      for (let i = 0; i < blocksInRange.length; i++) {
        const block = blocksInRange[i];
        const existingAttached = attachedByStart.get(block.startLine);
        const isEph = Boolean(
          ephemeral && getEphemeralBlockKey(block) === ephemeral.blockKey
        );
        // For secondary blocks in same range (e.g. trailing math), only mount if attached/ephemeral
        if (i > 0 && !existingAttached && !isEph) continue;

        nextActiveKeys.add(block.startLine);
        const sig = buildSlotSig(block, existingAttached, isEph);
        const prevSlot = this.slots.get(block.startLine);
        if (prevSlot && prevSlot.sig === sig) {
          if (prevSlot.host) prevInsertAfter = prevSlot.host;
          continue;
        }
        if (prevSlot) {
          this.disposeSlot(prevSlot);
          this.slots.delete(block.startLine);
        }

        if (existingAttached || isEph) {
          const { host, card } = this.createCardHost(
            prevInsertAfter,
            block,
            existingAttached,
            isEph
          );
          this.slots.set(block.startLine, { sig, host, card });
          prevInsertAfter = host;
        } else {
          const hoverCleanup = this.attachHoverTrigger(
            targetEl,
            prevInsertAfter,
            block,
            false
          );
          this.slots.set(block.startLine, { sig, hoverCleanup });
        }
      }
    }

    for (const [key, oldSlot] of this.slots.entries()) {
      if (!nextActiveKeys.has(key)) {
        this.disposeSlot(oldSlot);
        this.slots.delete(key);
      }
    }
  }
}

/**
 * Registers Obsidian Reading View integration so persisted threads and on-demand `+`
 * work identically when reading notes.
 */
export function createReadingViewProcessor(
  app: App,
  threadManager: ThreadManager,
  getSettings: () => PluginSettings
) {
  const docTextCache = new Map<string, CachedDocText>();

  return (el: HTMLElement, ctx: MarkdownPostProcessorContext): void => {
    const settings = getSettings();
    if (!ctx.sourcePath || isExcludedProjectPath(ctx.sourcePath, settings)) {
      return;
    }
    // Avoid nesting inside BlockMind's own rendered Markdown messages
    if (el.closest(".blockmind-widget-root")) {
      return;
    }

    const sectionInfo = ctx.getSectionInfo(el);
    if (!sectionInfo) return;

    const child = new ReadingBlockChild(
      el,
      app,
      threadManager,
      getSettings,
      ctx.sourcePath,
      sectionInfo.lineStart,
      sectionInfo.lineEnd,
      sectionInfo.text,
      docTextCache
    );
    ctx.addChild(child);
  };
}

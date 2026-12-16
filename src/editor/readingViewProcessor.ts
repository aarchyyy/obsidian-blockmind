import {
  App,
  MarkdownPostProcessorContext,
  MarkdownRenderChild,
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

class ReadingBlockChild extends MarkdownRenderChild {
  private cards: ThreadCardView[] = [];
  private unsubs: Array<() => void> = [];
  private hoverCleanups: Array<() => void> = [];
  private lastStructuralSig = "";
  private hasMountedOnce = false;

  constructor(
    containerEl: HTMLElement,
    private app: App,
    private threadManager: ThreadManager,
    private getSettings: () => PluginSettings,
    private sourcePath: string,
    private lineStart: number,
    private lineEnd: number,
    private sectionText: string
  ) {
    super(containerEl);
  }

  onload(): void {
    this.mountAll();
    this.unsubs.push(
      this.threadManager.on("threads-changed", (payload) => {
        if (!payload?.sourcePath || payload.sourcePath === this.sourcePath) {
          this.mountAll();
        }
      }),
      this.threadManager.on("ui-state-changed", (payload) => {
        if (!payload?.sourcePath || payload.sourcePath === this.sourcePath) {
          this.mountAll();
        }
      })
    );
  }

  onunload(): void {
    for (const u of this.unsubs) u();
    this.unsubs = [];
    this.disposeCards();
  }

  private disposeCards(): void {
    for (const cleanup of this.hoverCleanups) {
      cleanup();
    }
    this.hoverCleanups = [];
    for (const c of this.cards) {
      c.unload();
    }
    this.cards = [];
    const oldHosts = this.containerEl.querySelectorAll(
      ".blockmind-rv-host, .blockmind-rv-add-wrap, .blockmind-rv-anchor-marker"
    );
    oldHosts.forEach((n) => n.remove());
  }

  private mountCardAfterElement(
    anchorEl: HTMLElement,
    block: ParsedBlock,
    attached?: ResolvedBlockAnchor,
    isEphemeral = false
  ): void {
    const host = document.createElement("div");
    host.className = "blockmind-rv-host";
    anchorEl.insertAdjacentElement("afterend", host);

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
    this.cards.push(card);
  }

  private attachHoverTrigger(
    hoverTargetEl: HTMLElement,
    insertAfterEl: HTMLElement,
    block: ParsedBlock
  ): void {
    let hoverWrap: HTMLElement | null = null;
    let hideTimer: ReturnType<typeof setTimeout> | null = null;

    const show = () => {
      if (hideTimer) {
        clearTimeout(hideTimer);
        hideTimer = null;
      }
      if (hoverWrap) return;
      hoverWrap = document.createElement("div");
      hoverWrap.className = "blockmind-rv-add-wrap blockmind-add-bar";

      const btn = document.createElement("button");
      btn.className = "blockmind-add-btn";
      btn.type = "button";
      btn.innerHTML = `<span class="blockmind-add-plus">+</span><span>Chat</span>`;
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
      hoverWrap.addEventListener("mouseenter", () => {
        if (hideTimer) {
          clearTimeout(hideTimer);
          hideTimer = null;
        }
      });
      hoverWrap.addEventListener("mouseleave", scheduleHide);

      insertAfterEl.insertAdjacentElement("afterend", hoverWrap);
    };

    const scheduleHide = () => {
      if (hideTimer) clearTimeout(hideTimer);
      hideTimer = setTimeout(() => {
        hoverWrap?.remove();
        hoverWrap = null;
      }, 180);
    };

    hoverTargetEl.addEventListener("mouseenter", show);
    hoverTargetEl.addEventListener("mouseleave", scheduleHide);

    this.hoverCleanups.push(() => {
      hoverTargetEl.removeEventListener("mouseenter", show);
      hoverTargetEl.removeEventListener("mouseleave", scheduleHide);
      if (hideTimer) {
        clearTimeout(hideTimer);
        hideTimer = null;
      }
      hoverWrap?.remove();
      hoverWrap = null;
    });
  }

  private mountAll(): void {
    const threads = this.threadManager.getThreadsForSource(this.sourcePath);
    const { blocks, attached } = resolveThreadsForDocument(
      this.sectionText,
      threads,
      this.sourcePath
    );

    const blocksInRange = blocks.filter(
      (b) => b.startLine >= this.lineStart && b.endLine <= this.lineEnd
    );
    if (blocksInRange.length === 0) {
      if (this.lastStructuralSig !== "" || this.hasMountedOnce) {
        this.disposeCards();
        this.lastStructuralSig = "";
        this.hasMountedOnce = false;
      }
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

    const sigParts: string[] = [];
    for (const b of blocksInRange) {
      const a = attachedByStart.get(b.startLine);
      const isEph = Boolean(
        ephemeral && getEphemeralBlockKey(b) === ephemeral.blockKey
      );
      if (a || isEph) {
        sigParts.push(
          `${b.startLine}:${a ? a.threads.map((t) => t.threadId).join(",") : ""}:${
            isEph
              ? `${ephemeral!.blockKey}#${ephemeral!.forkParent?.threadId || ""}#${ephemeral!.nonce}`
              : ""
          }`
        );
      }
    }
    const structuralSig = sigParts.join("|");
    if (this.hasMountedOnce && structuralSig === this.lastStructuralSig) {
      return;
    }
    this.lastStructuralSig = structuralSig;
    this.hasMountedOnce = true;

    this.disposeCards();

    // Handle <li> items individually ONLY when this section actually represents a Markdown list
    const listItems = Array.from(
      this.containerEl.querySelectorAll("li")
    ) as HTMLElement[];
    const listBlocks = blocksInRange.filter((b) => b.type === "list-item");

    if (listItems.length > 0 && listBlocks.length > 0) {
      const usedStarts = new Set<number>();

      for (const li of listItems) {
        // Extract only direct text of this <li> (excluding nested sub-lists)
        const clone = li.cloneNode(true) as HTMLElement;
        clone.querySelectorAll("ul, ol").forEach((sub) => sub.remove());
        const liNorm = normalizeForFingerprint(clone.textContent || "");

        const matched =
          listBlocks.find(
            (b) =>
              !usedStarts.has(b.startLine) &&
              (b.fingerprint === liNorm ||
                (liNorm.length > 8 && b.fingerprint.startsWith(liNorm.slice(0, 16))))
          ) || listBlocks.find((b) => !usedStarts.has(b.startLine));

        if (!matched) continue;
        usedStarts.add(matched.startLine);

        const subList = li.querySelector(":scope > ul, :scope > ol");
        const mountTarget = document.createElement("span");
        mountTarget.className = "blockmind-rv-anchor-marker";
        if (subList) {
          li.insertBefore(mountTarget, subList);
        } else {
          li.appendChild(mountTarget);
        }

        const existingAttached = attachedByStart.get(matched.startLine);
        const isEph = Boolean(
          ephemeral && getEphemeralBlockKey(matched) === ephemeral.blockKey
        );

        if (existingAttached || isEph) {
          this.mountCardAfterElement(
            mountTarget,
            matched,
            existingAttached,
            isEph
          );
        } else {
          this.attachHoverTrigger(li, mountTarget, matched);
        }
      }
      return;
    }

    // Standard single-block element (paragraph, heading, code, blockquote, table)
    const primaryBlock = blocksInRange[0];
    const targetEl =
      (this.containerEl.firstElementChild as HTMLElement | null) ||
      this.containerEl;

    const existingAttached = attachedByStart.get(primaryBlock.startLine);
    const isEph = Boolean(
      ephemeral && getEphemeralBlockKey(primaryBlock) === ephemeral.blockKey
    );

    if (existingAttached || isEph) {
      this.mountCardAfterElement(
        targetEl,
        primaryBlock,
        existingAttached,
        isEph
      );
    } else {
      this.attachHoverTrigger(targetEl, targetEl, primaryBlock);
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
      sectionInfo.text
    );
    ctx.addChild(child);
  };
}

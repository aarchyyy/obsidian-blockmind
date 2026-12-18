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
  BlockType,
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

export type DomBlockKind =
  | "heading"
  | "paragraph"
  | "code"
  | "blockquote"
  | "callout"
  | "table"
  | "math"
  | "generic";

export interface DomBlockCandidate {
  el: HTMLElement;
  kind: DomBlockKind;
  norm: string;
}

export interface PairedNonListBlock {
  block: ParsedBlock;
  domEl: HTMLElement | null;
}

const SKIPPED_DIRECT_TAGS = new Set([
  "UL",
  "OL",
  "HR",
  "BR",
  "STYLE",
  "SCRIPT",
  "LINK",
  "META",
]);

function hasClass(el: HTMLElement, cls: string): boolean {
  return Boolean(el.classList?.contains?.(cls));
}

function isBlockMindOwnedElement(el: HTMLElement): boolean {
  return (
    hasClass(el, "blockmind-rv-host") ||
    hasClass(el, "blockmind-rv-add-wrap") ||
    hasClass(el, "blockmind-rv-anchor-marker") ||
    hasClass(el, "blockmind-widget-root")
  );
}

/**
 * Selects the ParsedBlocks owned by a Reading View section `[lineStart, lineEnd]`.
 *
 * Primary rule: any block whose `startLine` falls inside `[lineStart, lineEnd]`.
 * Because Obsidian Reading View sections cover disjoint line ranges, each block's
 * `startLine` maps to at most one section while tolerating trailing `^ai-*` anchor
 * lines or 1-line `lineEnd` discrepancies (tables, math, compact lists).
 *
 * Fallback rule: when no block starts inside `[lineStart, lineEnd]`, tolerates an
 * off-by-1 `lineStart` discrepancy (e.g. wrapper/fence/callout) if the block overlaps
 * the section and matches `containerText` (when provided).
 */
export function selectBlocksForSection(
  blocks: ParsedBlock[],
  lineStart: number,
  lineEnd: number,
  containerText?: string
): ParsedBlock[] {
  const primary = blocks.filter(
    (b) => b.startLine >= lineStart && b.startLine <= lineEnd
  );
  if (primary.length > 0) {
    return primary;
  }

  const overlapping = blocks.filter(
    (b) =>
      b.startLine < lineStart &&
      b.startLine >= lineStart - 1 &&
      b.endLine >= lineStart &&
      b.endLine <= lineEnd + 1
  );
  if (overlapping.length === 0) return [];
  if (containerText === undefined) return overlapping;

  const norm = normalizeForFingerprint(containerText);
  if (!norm) return [];
  return overlapping.filter(
    (b) =>
      b.fingerprint === norm ||
      (norm.length > 6 && b.fingerprint.includes(norm.slice(0, 16))) ||
      (b.fingerprint.length > 6 && norm.includes(b.fingerprint.slice(0, 16)))
  );
}

/**
 * Collects top-level non-list block DOM elements inside a Reading View section container,
 * ignoring BlockMind's own injected nodes, list containers (`ul`/`ol`), and metadata headers.
 */
export function collectTopLevelNonListDomBlocks(
  containerEl: HTMLElement
): DomBlockCandidate[] {
  const out: DomBlockCandidate[] = [];
  const children = Array.from(containerEl.children || []) as HTMLElement[];

  for (const child of children) {
    if (isBlockMindOwnedElement(child)) continue;
    if (
      hasClass(child, "frontmatter-container") ||
      hasClass(child, "metadata-container") ||
      hasClass(child, "mod-header")
    ) {
      continue;
    }

    const tag = (child.tagName || "").toUpperCase();
    if (SKIPPED_DIRECT_TAGS.has(tag)) continue;

    let kind: DomBlockKind | null = null;
    if (/^H[1-6]$/.test(tag)) {
      kind = "heading";
    } else if (tag === "P") {
      kind = "paragraph";
    } else if (tag === "PRE") {
      kind = "code";
    } else if (tag === "TABLE") {
      kind = "table";
    } else if (tag === "BLOCKQUOTE") {
      kind = hasClass(child, "callout") ? "callout" : "blockquote";
    } else {
      const qs = (sel: string) => {
        try {
          return child.querySelector?.(sel) ?? null;
        } catch {
          return null;
        }
      };

      if (hasClass(child, "callout") || child.hasAttribute?.("data-callout")) {
        kind = "callout";
      } else if (
        hasClass(child, "math-block") ||
        qs(".math-block, mjx-container[display='true']")
      ) {
        kind = "math";
      } else if (
        hasClass(child, "table-wrapper") ||
        qs(":scope > table") ||
        (tag === "DIV" && qs("table") && !qs("ul, ol"))
      ) {
        kind = "table";
      } else if (qs(":scope > pre")) {
        kind = "code";
      } else if (qs(":scope > blockquote")) {
        kind = "blockquote";
      } else if (
        qs(":scope > h1, :scope > h2, :scope > h3, :scope > h4, :scope > h5, :scope > h6")
      ) {
        kind = "heading";
      } else if (qs(":scope > p")) {
        kind = "paragraph";
      } else if (qs(":scope > ul, :scope > ol")) {
        continue;
      } else if ((child.textContent || "").trim().length > 0) {
        kind = "generic";
      }
    }

    if (!kind) continue;
    out.push({
      el: child,
      kind,
      norm: normalizeForFingerprint(child.textContent || ""),
    });
  }

  return out;
}

function isKindCompatible(blockType: BlockType, domKind: DomBlockKind): boolean {
  if (domKind === "generic") return true;
  if (blockType === domKind) return true;
  if (
    (blockType === "callout" && domKind === "blockquote") ||
    (blockType === "blockquote" && domKind === "callout")
  ) {
    return true;
  }
  return false;
}

function isTextMatch(blockFp: string, domNorm: string): boolean {
  if (!blockFp || !domNorm) return false;
  if (blockFp === domNorm) return true;
  if (domNorm.length > 6 && blockFp.startsWith(domNorm.slice(0, 16))) {
    return true;
  }
  if (blockFp.length > 6 && domNorm.startsWith(blockFp.slice(0, 16))) {
    return true;
  }
  return false;
}

/**
 * Pairs non-list ParsedBlocks in a section 1-to-1 with top-level non-list DOM elements,
 * preferring exact semantic kind + text fingerprint match, then compatible kind in order.
 */
export function pairNonListBlocksToDom(
  blocks: ParsedBlock[],
  domBlocks: DomBlockCandidate[]
): PairedNonListBlock[] {
  const usedDom = new Set<number>();
  const results: PairedNonListBlock[] = [];

  for (const block of blocks) {
    let matchedIdx = -1;

    // 1. Compatible kind + fingerprint/prefix match
    for (let i = 0; i < domBlocks.length; i++) {
      if (usedDom.has(i)) continue;
      if (
        domBlocks[i].kind !== "generic" &&
        isKindCompatible(block.type, domBlocks[i].kind) &&
        isTextMatch(block.fingerprint, domBlocks[i].norm)
      ) {
        matchedIdx = i;
        break;
      }
    }

    // 2. Compatible concrete kind in document order
    if (matchedIdx === -1) {
      for (let i = 0; i < domBlocks.length; i++) {
        if (usedDom.has(i)) continue;
        if (
          domBlocks[i].kind !== "generic" &&
          isKindCompatible(block.type, domBlocks[i].kind)
        ) {
          matchedIdx = i;
          break;
        }
      }
    }

    // 3. Generic wrapper div (preferring text match first)
    if (matchedIdx === -1) {
      for (let i = 0; i < domBlocks.length; i++) {
        if (usedDom.has(i)) continue;
        if (
          domBlocks[i].kind === "generic" &&
          isTextMatch(block.fingerprint, domBlocks[i].norm)
        ) {
          matchedIdx = i;
          break;
        }
      }
    }
    if (matchedIdx === -1) {
      for (let i = 0; i < domBlocks.length; i++) {
        if (usedDom.has(i)) continue;
        if (domBlocks[i].kind === "generic") {
          matchedIdx = i;
          break;
        }
      }
    }

    // 4. Single-block fallback if Obsidian rendered an unexpected wrapper tag
    if (
      matchedIdx === -1 &&
      blocks.length === 1 &&
      domBlocks.length === 1 &&
      !usedDom.has(0)
    ) {
      matchedIdx = 0;
    }

    if (matchedIdx >= 0) {
      usedDom.add(matchedIdx);
      results.push({ block, domEl: domBlocks[matchedIdx].el });
    } else {
      results.push({ block, domEl: null });
    }
  }

  return results;
}

export class ReadingBlockChild extends MarkdownRenderChild {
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
      hoverWrap.className = isListItem
        ? "blockmind-rv-add-wrap blockmind-rv-add-wrap-li blockmind-add-bar"
        : "blockmind-rv-add-wrap blockmind-add-bar";

      const btn = document.createElement("button");
      btn.className = "blockmind-add-btn";
      btn.type = "button";
      btn.title = "在该段下方添加独立 AI 对话";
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

      btn.addEventListener("mouseenter", clearHide);
      hoverWrap.appendChild(btn);
      hoverWrap.addEventListener("mouseenter", clearHide);
      hoverWrap.addEventListener("mouseleave", (e: MouseEvent) => {
        const related = e.relatedTarget as Node | null;
        if (related && hoverTargetEl.contains(related)) return;
        scheduleHide();
      });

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
      }, 240);
    };

    if (isListItem) {
      const onOver = (e: MouseEvent) => {
        const innerLi = (e.target as HTMLElement | null)?.closest?.("li");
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

    const onLeave = (e: MouseEvent) => {
      const related = e.relatedTarget as Node | null;
      if (
        related &&
        (hoverWrap?.contains(related) || hoverTargetEl.contains(related))
      ) {
        return;
      }
      scheduleHide();
    };

    hoverTargetEl.addEventListener("mouseenter", show);
    hoverTargetEl.addEventListener("mouseleave", onLeave);

    return () => {
      hoverTargetEl.removeEventListener("mouseenter", show);
      hoverTargetEl.removeEventListener("mouseleave", onLeave);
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

  async mountAll(): Promise<void> {
    const seq = ++this.mountSeq;
    const docText = await this.resolveLatestDocText();
    // Do NOT bail out on `!this.containerEl.isConnected`: Obsidian runs
    // MarkdownPostProcessor while section containers are still detached from
    // the live DOM (or virtualized off-screen). `this.disposed` tracks unload.
    if (this.disposed || seq !== this.mountSeq) {
      return;
    }

    const threads = this.threadManager.getThreadsForSource(this.sourcePath);
    const { blocks, attached } = resolveThreadsForDocument(
      docText,
      threads,
      this.sourcePath
    );

    const blocksInRange = selectBlocksForSection(
      blocks,
      this.lineStart,
      this.lineEnd,
      this.containerEl.textContent || ""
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

    const listBlocks = blocksInRange.filter((b) => b.type === "list-item");
    const nonListBlocks = blocksInRange.filter((b) => b.type !== "list-item");

    // 1. Mount list-item blocks (including inside mixed <p> + <ul>/<ol> sections)
    if (listBlocks.length > 0) {
      const listItems = (
        Array.from(this.containerEl.querySelectorAll("li")) as HTMLElement[]
      ).filter(
        (li) =>
          !li.closest?.(
            ".blockmind-widget-root, .blockmind-rv-host, blockquote, .callout"
          )
      );

      if (listItems.length > 0) {
        const usedStarts = new Set<number>();

        for (const li of listItems) {
          const clone = li.cloneNode(true) as HTMLElement;
          clone
            .querySelectorAll(
              "ul, ol, .blockmind-rv-host, .blockmind-rv-add-wrap, .blockmind-rv-anchor-marker"
            )
            .forEach((sub) => sub.remove());
          const liNorm = normalizeForFingerprint(clone.textContent || "");

          const matched =
            listBlocks.find(
              (b) =>
                !usedStarts.has(b.startLine) &&
                isTextMatch(b.fingerprint, liNorm)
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
      }
    }

    // 2. Mount non-list blocks (headings, paragraphs, tables, callouts, blockquotes, code, math)
    // Always runs even when list items also exist in the same section.
    if (nonListBlocks.length > 0) {
      const isSingleNonListSection =
        blocksInRange.length === 1 && listBlocks.length === 0;

      if (isSingleNonListSection) {
        const block = nonListBlocks[0];
        const existingAttached = attachedByStart.get(block.startLine);
        const isEph = Boolean(
          ephemeral && getEphemeralBlockKey(block) === ephemeral.blockKey
        );
        nextActiveKeys.add(block.startLine);

        const sig = buildSlotSig(block, existingAttached, isEph);
        const prevSlot = this.slots.get(block.startLine);
        if (!prevSlot || prevSlot.sig !== sig) {
          if (prevSlot) {
            this.disposeSlot(prevSlot);
            this.slots.delete(block.startLine);
          }
          if (existingAttached || isEph) {
            const { host, card } = this.createCardHost(
              this.containerEl,
              block,
              existingAttached,
              isEph
            );
            this.slots.set(block.startLine, { sig, host, card });
          } else {
            // Bind hover on containerEl itself so tables/callouts/headings wrapped
            // or re-rendered by Obsidian keep a stable, flicker-free hover target.
            const hoverCleanup = this.attachHoverTrigger(
              this.containerEl,
              this.containerEl,
              block,
              false
            );
            this.slots.set(block.startLine, { sig, hoverCleanup });
          }
        }
      } else {
        const domBlocks = collectTopLevelNonListDomBlocks(this.containerEl);
        const paired = pairNonListBlocksToDom(nonListBlocks, domBlocks);

        let fallbackInsertAfter: HTMLElement =
          domBlocks[0]?.el ||
          (this.containerEl.firstElementChild as HTMLElement | null) ||
          this.containerEl;

        for (const { block, domEl } of paired) {
          const existingAttached = attachedByStart.get(block.startLine);
          const isEph = Boolean(
            ephemeral && getEphemeralBlockKey(block) === ephemeral.blockKey
          );

          // If Obsidian merged this block into an already-paired DOM node and
          // there is no attached thread or composer, avoid mounting duplicate `+ Chat`.
          if (!domEl && !existingAttached && !isEph) continue;

          const anchorEl = domEl || fallbackInsertAfter;
          nextActiveKeys.add(block.startLine);

          const sig = buildSlotSig(block, existingAttached, isEph);
          const prevSlot = this.slots.get(block.startLine);
          if (prevSlot && prevSlot.sig === sig) {
            fallbackInsertAfter = prevSlot.host || anchorEl;
            continue;
          }
          if (prevSlot) {
            this.disposeSlot(prevSlot);
            this.slots.delete(block.startLine);
          }

          if (existingAttached || isEph) {
            const { host, card } = this.createCardHost(
              anchorEl,
              block,
              existingAttached,
              isEph
            );
            this.slots.set(block.startLine, { sig, host, card });
            fallbackInsertAfter = host;
          } else {
            const hoverCleanup = this.attachHoverTrigger(
              anchorEl,
              anchorEl,
              block,
              false
            );
            this.slots.set(block.startLine, { sig, hoverCleanup });
            fallbackInsertAfter = anchorEl;
          }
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

import {
  Extension,
  RangeSetBuilder,
  StateEffect,
  StateField,
  Text,
} from "@codemirror/state";
import {
  Decoration,
  DecorationSet,
  EditorView,
  ViewPlugin,
  ViewUpdate,
  WidgetType,
} from "@codemirror/view";
import {
  App,
  editorInfoField,
  editorLivePreviewField,
} from "obsidian";
import { resolveThreadsForDocument } from "../anchor/blockAnchorEngine";
import { findBlockAtLine, parseMarkdownBlocks } from "../anchor/blockParser";
import { ThreadManager, getEphemeralBlockKey } from "../core/threadManager";
import { isExcludedProjectPath } from "../memory/projectResolver";
import type {
  ParsedBlock,
  PluginSettings,
  ThreadDocument,
} from "../types/models";
import { ThreadCardView } from "../ui/threadCardComponent";

export const refreshBlockMindEffect = StateEffect.define<void>();
export const setHoverBlockLineEffect = StateEffect.define<number | null>();

const cardComponentByDom = new WeakMap<HTMLElement, ThreadCardView>();

class ThreadCardWidget extends WidgetType {
  constructor(
    private readonly app: App,
    private readonly threadManager: ThreadManager,
    private readonly getSettings: () => PluginSettings,
    private readonly sourcePath: string,
    private readonly block: ParsedBlock,
    private readonly threads: ThreadDocument[],
    private readonly isStale: boolean,
    private readonly recovered: boolean,
    private readonly signature: string,
    private readonly mountedRegistry: Map<string, Set<ThreadCardView>>
  ) {
    super();
  }

  eq(other: WidgetType): boolean {
    return (
      other instanceof ThreadCardWidget && other.signature === this.signature
    );
  }

  ignoreEvent(): boolean {
    return true;
  }

  toDOM(): HTMLElement {
    const wrapper = document.createElement("div");
    wrapper.className = "blockmind-cm-widget-host";
    wrapper.contentEditable = "false";
    wrapper.setAttribute("contenteditable", "false");
    const card = new ThreadCardView(
      this.app,
      wrapper,
      this.threadManager,
      this.getSettings,
      {
        sourcePath: this.sourcePath,
        block: this.block,
        threads: this.threads,
        isStale: this.isStale,
        recoveredByFingerprint: this.recovered,
      }
    );
    card.load();
    cardComponentByDom.set(wrapper, card);
    let set = this.mountedRegistry.get(this.signature);
    if (!set) {
      set = new Set();
      this.mountedRegistry.set(this.signature, set);
    }
    set.add(card);
    return wrapper;
  }

  destroy(dom: HTMLElement): void {
    const card = cardComponentByDom.get(dom);
    if (card) {
      const set = this.mountedRegistry.get(this.signature);
      if (set) {
        set.delete(card);
        if (set.size === 0) {
          this.mountedRegistry.delete(this.signature);
        }
      }
      card.unload();
      cardComponentByDom.delete(dom);
    }
  }
}

class EphemeralComposerWidget extends WidgetType {
  constructor(
    private readonly app: App,
    private readonly threadManager: ThreadManager,
    private readonly getSettings: () => PluginSettings,
    private readonly sourcePath: string,
    private readonly block: ParsedBlock,
    private readonly signature: string
  ) {
    super();
  }

  eq(other: WidgetType): boolean {
    return (
      other instanceof EphemeralComposerWidget &&
      other.signature === this.signature
    );
  }

  ignoreEvent(): boolean {
    return true;
  }

  toDOM(): HTMLElement {
    const wrapper = document.createElement("div");
    wrapper.className = "blockmind-cm-widget-host";
    wrapper.contentEditable = "false";
    wrapper.setAttribute("contenteditable", "false");
    const card = new ThreadCardView(
      this.app,
      wrapper,
      this.threadManager,
      this.getSettings,
      {
        sourcePath: this.sourcePath,
        block: this.block,
        threads: [],
        ephemeral: this.threadManager.ephemeralComposer || undefined,
      }
    );
    card.load();
    cardComponentByDom.set(wrapper, card);
    return wrapper;
  }

  destroy(dom: HTMLElement): void {
    const card = cardComponentByDom.get(dom);
    if (card) {
      card.unload();
      cardComponentByDom.delete(dom);
    }
  }
}

export class AddThreadPillWidget extends WidgetType {
  constructor(
    private readonly threadManager: ThreadManager,
    private readonly sourcePath: string,
    private readonly blockStartLine: number,
    private readonly getBlocks: (doc: Text) => ParsedBlock[],
    private readonly fallbackBlock: ParsedBlock,
    private readonly signature: string
  ) {
    super();
  }

  eq(other: WidgetType): boolean {
    return (
      other instanceof AddThreadPillWidget &&
      other.signature === this.signature
    );
  }

  ignoreEvent(): boolean {
    return true;
  }

  toDOM(view: EditorView): HTMLElement {
    const host = document.createElement("div");
    host.className = "blockmind-add-bar blockmind-cm-add-bar";
    host.contentEditable = "false";
    host.setAttribute("contenteditable", "false");

    const btn = document.createElement("button");
    btn.className = "blockmind-add-btn";
    btn.type = "button";
    btn.title = "在该段下方添加独立 AI 对话";
    btn.innerHTML = `<span class="blockmind-add-plus">+</span><span>Chat</span>`;

    btn.addEventListener("mousedown", (e) => {
      // Prevent editor blur/cursor jump when clicking the `+` button
      e.preventDefault();
      e.stopPropagation();
    });
    btn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      const sel = view.state.selection.main;
      let selectedQuote = "";
      if (!sel.empty && sel.to - sel.from <= 1200) {
        selectedQuote = view.state.doc.sliceString(sel.from, sel.to).trim();
      }
      const liveBlocks = this.getBlocks(view.state.doc);
      const liveBlock =
        liveBlocks.find((b) => b.startLine === this.blockStartLine) ||
        findBlockAtLine(liveBlocks, this.blockStartLine) ||
        this.fallbackBlock;
      this.threadManager.openEphemeralComposer(this.sourcePath, liveBlock, {
        initialQuote: selectedQuote || undefined,
      });
    });

    host.appendChild(btn);
    return host;
  }
}

/**
 * Creates the CodeMirror 6 Live Preview extension suite:
 * - StateField-backed block widgets (avoiding ViewPlugin block decoration errors);
 * - Zero-overhead single-block `+` trigger rendered ONLY for the active hovered/focused block;
 * - Strict ignoreEvent() so typing inside inline threads never edits the Markdown note.
 */
export function createBlockMindEditorExtension(
  app: App,
  threadManager: ThreadManager,
  getSettings: () => PluginSettings
): Extension[] {
  const parsedCache = new WeakMap<Text, ParsedBlock[]>();
  const mountedCardsBySig = new Map<string, Set<ThreadCardView>>();

  const getBlocksCached = (doc: Text): ParsedBlock[] => {
    let blocks = parsedCache.get(doc);
    if (!blocks) {
      blocks = parseMarkdownBlocks(doc.toString());
      parsedCache.set(doc, blocks);
    }
    return blocks;
  };

  const activeBlockLineField = StateField.define<number | null>({
    create(state) {
      const head = state.selection.main.head;
      return state.doc.lineAt(head).number - 1;
    },
    update(value, tr) {
      for (const eff of tr.effects) {
        if (eff.is(setHoverBlockLineEffect)) {
          return eff.value;
        }
      }
      if (tr.selection && !tr.docChanged) {
        return tr.state.doc.lineAt(tr.selection.main.head).number - 1;
      }
      if (tr.docChanged) {
        const activeEl =
          typeof document !== "undefined" ? document.activeElement : null;
        if (activeEl?.closest?.(".blockmind-widget-root")) {
          return value;
        }
        return tr.state.doc.lineAt(tr.state.selection.main.head).number - 1;
      }
      return value;
    },
  });

  const buildDecorations = (
    state: EditorView["state"],
    activeLine: number | null
  ): DecorationSet => {
    const info = state.field(editorInfoField, false);
    const sourcePath = info?.file?.path;
    if (!sourcePath) return Decoration.none;

    const isLivePreview = state.field(editorLivePreviewField, false);
    if (isLivePreview === false) return Decoration.none;

    const settings = getSettings();
    if (isExcludedProjectPath(sourcePath, settings)) {
      return Decoration.none;
    }

    const blocks = getBlocksCached(state.doc);
    if (blocks.length === 0) return Decoration.none;

    const threads = threadManager.getThreadsForSource(sourcePath);
    const { attached } = resolveThreadsForDocument(
      "",
      threads,
      sourcePath,
      blocks
    );

    const ephemeral =
      threadManager.ephemeralComposer?.sourcePath === sourcePath
        ? threadManager.ephemeralComposer
        : null;

    let ephemeralTargetBlock: ParsedBlock | undefined;
    if (ephemeral) {
      ephemeralTargetBlock =
        blocks.find((b) => getEphemeralBlockKey(b) === ephemeral.blockKey) ||
        blocks.find((b) => b.contentHash === ephemeral.block.contentHash) ||
        blocks.find((b) => b.startLine === ephemeral.block.startLine);
      if (ephemeralTargetBlock) {
        ephemeral.block = ephemeralTargetBlock;
        ephemeral.blockKey = getEphemeralBlockKey(ephemeralTargetBlock);
      }
    }

    const occupiedLines = new Set<number>();
    const pendingWidgets: Array<{ pos: number; deco: Decoration }> = [];
    const deferredAnchorUpdates: Array<{
      sig: string;
      block: ParsedBlock;
      isStale: boolean;
      recovered: boolean;
    }> = [];

    for (const anchor of attached) {
      const lineNum1 = Math.min(
        state.doc.lines,
        Math.max(1, anchor.block.anchorLine + 1)
      );
      const pos = state.doc.line(lineNum1).to;
      occupiedLines.add(anchor.block.startLine);

      // Structural-only signature: CM6 keeps DOM widget alive across streaming, starring, mode switches, and text edits
      const sig = `${sourcePath}#${anchor.block.blockId || anchor.block.startLine}#${anchor.threads.map((t) => t.threadId).join(",")}`;
      if (mountedCardsBySig.has(sig)) {
        deferredAnchorUpdates.push({
          sig,
          block: anchor.block,
          isStale: anchor.isStale,
          recovered: anchor.recoveredByFingerprint,
        });
      }

      pendingWidgets.push({
        pos,
        deco: Decoration.widget({
          widget: new ThreadCardWidget(
            app,
            threadManager,
            getSettings,
            sourcePath,
            anchor.block,
            anchor.threads,
            anchor.isStale,
            anchor.recoveredByFingerprint,
            sig,
            mountedCardsBySig
          ),
          side: 1,
          block: true,
        }),
      });
    }

    if (deferredAnchorUpdates.length > 0) {
      queueMicrotask(() => {
        for (const item of deferredAnchorUpdates) {
          const cards = mountedCardsBySig.get(item.sig);
          if (!cards) continue;
          for (const card of cards) {
            card.updateAnchorMetadata(item.block, item.isStale, item.recovered);
          }
        }
      });
    }

    if (
      ephemeral &&
      ephemeralTargetBlock &&
      !occupiedLines.has(ephemeralTargetBlock.startLine)
    ) {
      const lineNum1 = Math.min(
        state.doc.lines,
        Math.max(1, ephemeralTargetBlock.anchorLine + 1)
      );
      const pos = state.doc.line(lineNum1).to;
      occupiedLines.add(ephemeralTargetBlock.startLine);

      const sig = `eph#${sourcePath}#${ephemeral.blockKey}#${ephemeral.forkParent?.threadId || ""}#${ephemeral.nonce}`;
      pendingWidgets.push({
        pos,
        deco: Decoration.widget({
          widget: new EphemeralComposerWidget(
            app,
            threadManager,
            getSettings,
            sourcePath,
            ephemeralTargetBlock,
            sig
          ),
          side: 1,
          block: true,
        }),
      });
    }

    // Zero-overhead `+` pill: render ONLY under the 1 active hovered/cursor block if it has no widget yet
    if (activeLine !== null) {
      const activeBlock = findBlockAtLine(blocks, activeLine);
      if (activeBlock && !occupiedLines.has(activeBlock.startLine)) {
        const lineNum1 = Math.min(
          state.doc.lines,
          Math.max(1, activeBlock.anchorLine + 1)
        );
        const pos = state.doc.line(lineNum1).to;
        const sig = `add#${sourcePath}#${activeBlock.startLine}`;
        pendingWidgets.push({
          pos,
          deco: Decoration.widget({
            widget: new AddThreadPillWidget(
              threadManager,
              sourcePath,
              activeBlock.startLine,
              getBlocksCached,
              activeBlock,
              sig
            ),
            side: 1,
            block: true,
          }),
        });
      }
    }

    pendingWidgets.sort((a, b) => a.pos - b.pos);
    const builder = new RangeSetBuilder<Decoration>();
    for (const item of pendingWidgets) {
      builder.add(item.pos, item.pos, item.deco);
    }
    return builder.finish();
  };

  const blockMindField = StateField.define<DecorationSet>({
    create(state) {
      const activeLine = state.field(activeBlockLineField, false) ?? null;
      return buildDecorations(state, activeLine);
    },
    update(deco, tr) {
      let shouldRebuild = tr.docChanged;
      if (
        !shouldRebuild &&
        tr.startState.field(editorLivePreviewField, false) !==
          tr.state.field(editorLivePreviewField, false)
      ) {
        shouldRebuild = true;
      }
      if (
        !shouldRebuild &&
        tr.startState.field(editorInfoField, false)?.file?.path !==
          tr.state.field(editorInfoField, false)?.file?.path
      ) {
        shouldRebuild = true;
      }
      for (const eff of tr.effects) {
        if (
          eff.is(refreshBlockMindEffect) ||
          eff.is(setHoverBlockLineEffect)
        ) {
          shouldRebuild = true;
        }
      }
      if (!shouldRebuild && tr.selection) {
        const prevLine = tr.startState.field(activeBlockLineField, false);
        const nextLine = tr.state.field(activeBlockLineField, false);
        if (prevLine !== nextLine) shouldRebuild = true;
      }
      if (!shouldRebuild) return deco;

      const activeLine = tr.state.field(activeBlockLineField, false) ?? null;
      return buildDecorations(tr.state, activeLine);
    },
    provide: (f) => EditorView.decorations.from(f),
  });

  const coordinatorPlugin = ViewPlugin.fromClass(
    class {
      private unsubs: Array<() => void> = [];
      private rafId: number | null = null;
      private refreshRafId: number | null = null;
      private leaveTimer: ReturnType<typeof setTimeout> | null = null;
      private pendingRefresh = false;
      private lastHoverBlockStart: number | null = null;

      private clearLeaveTimer = () => {
        if (this.leaveTimer !== null) {
          clearTimeout(this.leaveTimer);
          this.leaveTimer = null;
        }
      };

      private onMouseMove = (e: MouseEvent) => {
        this.clearLeaveTimer();
        if (e.buttons !== 0) return;
        const isLivePreview = this.view.state.field(
          editorLivePreviewField,
          false
        );
        if (isLivePreview === false) return;
        const info = this.view.state.field(editorInfoField, false);
        const sourcePath = info?.file?.path;
        if (!sourcePath || isExcludedProjectPath(sourcePath, getSettings())) {
          return;
        }
        const target = e.target as HTMLElement | null;
        if (
          target &&
          (target.closest(".blockmind-widget-root") ||
            target.closest(".blockmind-add-bar"))
        ) {
          return;
        }
        if (this.rafId !== null) return;
        const x = e.clientX;
        const y = e.clientY;
        const hoverTarget = target;
        this.rafId = window.requestAnimationFrame(() => {
          this.rafId = null;
          if (!this.view.dom.isConnected) return;
          const line = resolveLineFromPointer(this.view, x, y, hoverTarget);
          if (line === null) return;
          const blocks = getBlocksCached(this.view.state.doc);
          const block = findBlockAtLine(blocks, line);
          const nextStart = block ? block.startLine : null;
          if (nextStart !== this.lastHoverBlockStart) {
            this.lastHoverBlockStart = nextStart;
            try {
              this.view.dispatch({
                effects: setHoverBlockLineEffect.of(line),
              });
            } catch {
              // Ignore if view was destroyed before frame fired
            }
          }
        });
      };

      private onMouseLeave = (e: MouseEvent) => {
        if (this.rafId !== null) {
          window.cancelAnimationFrame(this.rafId);
          this.rafId = null;
        }
        const related = e.relatedTarget as HTMLElement | null;
        if (!shouldClearHoverOnMouseLeave(related)) {
          return;
        }
        this.clearLeaveTimer();
        this.leaveTimer = setTimeout(() => {
          this.leaveTimer = null;
          this.lastHoverBlockStart = null;
          if (!this.view.dom.isConnected) return;
          const fallbackLine = this.view.hasFocus
            ? this.view.state.doc.lineAt(this.view.state.selection.main.head)
                .number - 1
            : null;
          try {
            this.view.dispatch({
              effects: setHoverBlockLineEffect.of(fallbackLine),
            });
          } catch {
            // Ignore if view was destroyed
          }
        }, 220);
      };

      constructor(private view: EditorView) {
        this.view.dom.addEventListener("mousemove", this.onMouseMove);
        this.view.dom.addEventListener("mouseleave", this.onMouseLeave);

        const scheduleRefresh = (payload?: Record<string, unknown>) => {
          const info = this.view.state.field(editorInfoField, false);
          const currentPath = info?.file?.path;
          if (
            payload?.sourcePath &&
            currentPath &&
            payload.sourcePath !== currentPath
          ) {
            return;
          }
          if (this.pendingRefresh) return;
          this.pendingRefresh = true;
          this.refreshRafId = window.requestAnimationFrame(() => {
            this.refreshRafId = null;
            this.pendingRefresh = false;
            try {
              this.view.dispatch({
                effects: refreshBlockMindEffect.of(undefined),
              });
            } catch {
              // Ignore if view was destroyed before frame fired
            }
          });
        };

        this.unsubs.push(
          threadManager.on("threads-changed", scheduleRefresh),
          threadManager.on("ui-state-changed", scheduleRefresh)
        );
      }

      update(update: ViewUpdate): void {
        const prevPath = update.startState.field(editorInfoField, false)?.file?.path;
        const nextPath = update.state.field(editorInfoField, false)?.file?.path;
        if (prevPath !== nextPath) {
          this.lastHoverBlockStart = null;
        }
        if (update.selectionSet || update.docChanged || prevPath !== nextPath) {
          const line = update.state.field(activeBlockLineField, false);
          if (line !== null && line !== undefined) {
            const blocks = getBlocksCached(update.state.doc);
            const block = findBlockAtLine(blocks, line);
            this.lastHoverBlockStart = block ? block.startLine : null;
          }
        }
      }

      destroy(): void {
        this.view.dom.removeEventListener("mousemove", this.onMouseMove);
        this.view.dom.removeEventListener("mouseleave", this.onMouseLeave);
        this.clearLeaveTimer();
        if (this.rafId !== null) {
          window.cancelAnimationFrame(this.rafId);
        }
        if (this.refreshRafId !== null) {
          window.cancelAnimationFrame(this.refreshRafId);
        }
        for (const u of this.unsubs) u();
        this.unsubs = [];
      }
    }
  );

  return [activeBlockLineField, blockMindField, coordinatorPlugin];
}

/**
 * Resolves a 0-indexed document line from pointer coordinates, falling back to
 * `posAtDOM` so hovering Live Preview block widgets (tables, math, callouts,
 * embeds) reliably exposes the `+ Chat` pill.
 */
export function resolveLineFromPointer(
  view: {
    posAtCoords: (
      coords: { x: number; y: number },
      precise: false
    ) => number | null;
    posAtDOM: EditorView["posAtDOM"];
    contentDOM: HTMLElement;
    state: { doc: Text };
  },
  x: number,
  y: number,
  target: HTMLElement | null
): number | null {
  let pos: number | null = null;
  try {
    pos = view.posAtCoords({ x, y }, false);
  } catch {
    pos = null;
  }

  if (pos === null && target && view.contentDOM?.contains?.(target)) {
    let cur: HTMLElement | null = target;
    while (cur && cur !== view.contentDOM) {
      try {
        const candidate = view.posAtDOM(cur);
        if (typeof candidate === "number" && Number.isFinite(candidate)) {
          pos = candidate;
          break;
        }
      } catch {
        // Walk up to the widget wrapper managed by CodeMirror
      }
      cur = cur.parentElement;
    }
  }

  if (pos === null) return null;
  const maxPos = view.state.doc.length;
  const clamped = Math.min(maxPos, Math.max(0, pos));
  return view.state.doc.lineAt(clamped).number - 1;
}

/**
 * Determines whether a `mouseleave` from the editor DOM should schedule clearing
 * the active `+ Chat` hover bar.
 *
 * Returns `false` when the pointer moves to a native context menu, DevTools, or
 * outside the window (`relatedTarget === null`), or into an Obsidian `.menu` or
 * BlockMind widget/bar so `+ Chat` stays visible while unfocused.
 */
export function shouldClearHoverOnMouseLeave(
  relatedTarget: HTMLElement | null
): boolean {
  if (!relatedTarget) return false;
  if (
    relatedTarget.closest?.(
      ".blockmind-add-bar, .blockmind-widget-root, .menu"
    )
  ) {
    return false;
  }
  return true;
}

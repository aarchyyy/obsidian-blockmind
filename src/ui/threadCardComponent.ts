import { App, Component, Keymap, MarkdownRenderer, Notice } from "obsidian";
import { EphemeralComposerState, ThreadManager } from "../core/threadManager";
import type { MasteryCheckAction } from "../llm/orchestrator";
import { isLocalhostBaseUrl } from "../llm/transport";
import { resolveProjectForPath } from "../memory/projectResolver";
import { isNotebookPath } from "../notebook/notebookParser";
import type {
  MasteryStatus,
  MemoryMode,
  ParsedBlock,
  PluginSettings,
  ThreadDocument,
  ThreadMessage,
  ThreadReference,
  ToolCallTrace,
} from "../types/models";
import {
  DistillPreviewModal,
  MemoryAppendModal,
  ReferencePickerModal,
  StageForkPickerModal,
} from "./modals";

const MASTERY_LABELS: Record<MasteryStatus, string> = {
  unassessed: "未评估",
  learning: "待消化",
  shaky: "一知半解",
  mastered: "已掌握",
};

const MEMORY_MODE_LABELS: Record<MemoryMode, string> = {
  auto: "自动",
  project: "全项目",
  stage: "阶段",
  section: "本章",
};

const CONNECT_CONTEXT_PROMPT =
  "请结合项目前文与相关笔记，说明这一段与前面内容的衔接、演进或依赖关系。";

/**
 * Extracts currently selected text strictly scoped inside `rootEl`
 * (covering both `<textarea>`/`<input>` selection and DOM Range selection).
 */
export function extractSelectionTextWithin(rootEl: HTMLElement): string {
  const doc = rootEl.ownerDocument;
  const win = doc?.defaultView ?? (typeof window !== "undefined" ? window : null);
  const sel = win?.getSelection();

  if (sel && !sel.isCollapsed && sel.rangeCount > 0) {
    const anchorInside = sel.anchorNode ? rootEl.contains(sel.anchorNode) : false;
    const focusInside = sel.focusNode ? rootEl.contains(sel.focusNode) : false;
    const range = sel.getRangeAt(0);
    const commonInside = rootEl.contains(range.commonAncestorContainer);
    if (anchorInside || focusInside || commonInside) {
      return sel.toString();
    }
    // Selection is actively outside this card
    return "";
  }

  const activeEl = doc?.activeElement;
  if (
    activeEl &&
    rootEl.contains(activeEl) &&
    (activeEl.tagName === "TEXTAREA" || activeEl.tagName === "INPUT")
  ) {
    const inputEl = activeEl as HTMLTextAreaElement | HTMLInputElement;
    const start = inputEl.selectionStart ?? 0;
    const end = inputEl.selectionEnd ?? 0;
    if (end > start) {
      return inputEl.value.slice(start, end);
    }
  }

  return "";
}

async function copyTextWithFallback(
  text: string,
  doc: Document
): Promise<boolean> {
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fall back to execCommand below
    }
  }
  try {
    const ta = doc.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.left = "-9999px";
    doc.body.appendChild(ta);
    ta.select();
    const ok = doc.execCommand("copy");
    ta.remove();
    return ok;
  } catch {
    return false;
  }
}

export interface ThreadCardMountOptions {
  sourcePath: string;
  block: ParsedBlock;
  threads: ThreadDocument[];
  isStale?: boolean;
  recoveredByFingerprint?: boolean;
  ephemeral?: EphemeralComposerState;
  forceExpanded?: boolean;
  compactHeader?: boolean;
}

/**
 * Reusable Obsidian Component rendering either:
 * - A persisted block thread (minimalist collapsed pill OR full interactive card with branches), OR
 * - A zero-overhead ephemeral `+ Chat` composer before the first message is sent.
 */
export class ThreadCardView extends Component {
  private rootEl: HTMLElement;
  private streamingBodyEl: HTMLElement | null = null;
  private streamingReasoningEl: HTMLElement | null = null;
  private streamingToolsEl: HTMLElement | null = null;
  private provenanceOpen = false;
  private overflowOpen = false;
  private stalePreviewOpen = false;
  private deleteArmedUntil = 0;
  private deleteResetTimer: ReturnType<typeof setTimeout> | null = null;
  private activePresetIdx: number | null = null;
  private pendingQuote = "";
  private pendingRefs: ThreadReference[] = [];
  private draftText = "";
  private currentStreamingKey: string | null = null;
  private mdRenderChild: Component | null = null;
  private shouldAutoFocusOnOpen = false;
  private lastRenderedMessageCount = 0;
  private isSubmitting = false;
  private unsubscribers: Array<() => void> = [];
  private domCleanups: Array<() => void> = [];

  constructor(
    private app: App,
    private containerEl: HTMLElement,
    private threadManager: ThreadManager,
    private getSettings: () => PluginSettings,
    private options: ThreadCardMountOptions
  ) {
    super();
    this.rootEl = this.containerEl.createDiv({ cls: "blockmind-widget-root" });
    this.rootEl.setAttribute("contenteditable", "false");
    if (options.ephemeral) {
      this.shouldAutoFocusOnOpen = true;
      if (options.ephemeral.initialQuote) {
        this.pendingQuote = options.ephemeral.initialQuote;
      }
    }
  }

  onload(): void {
    this.attachDomIsolation();
    this.render();
    const matchesTarget = (
      payload?: Record<string, unknown>
    ): boolean => {
      if (!payload) return true;
      const sp = payload.sourcePath as string | undefined;
      if (sp && sp !== this.options.sourcePath) return false;
      const tid = payload.threadId as string | undefined;
      if (tid) {
        const known = this.threadManager.getThread(tid);
        if (known && known.blockId !== this.options.block.blockId) {
          return false;
        }
      }
      return true;
    };

    this.unsubscribers.push(
      this.threadManager.on("stream-updated", (payload) => {
        const tid = payload?.threadId as string | undefined;
        if (tid && tid === this.currentStreamingKey) {
          this.updateStreamingInPlace(tid);
        }
      }),
      this.threadManager.on("threads-changed", (payload) => {
        if (matchesTarget(payload)) {
          this.refreshFromStore();
        }
      }),
      this.threadManager.on("ui-state-changed", (payload) => {
        if (matchesTarget(payload)) {
          this.refreshFromStore();
        }
      })
    );
  }

  onunload(): void {
    if (this.deleteResetTimer) {
      clearTimeout(this.deleteResetTimer);
      this.deleteResetTimer = null;
    }
    for (const unsub of this.unsubscribers) unsub();
    this.unsubscribers = [];
    for (const fn of this.domCleanups) fn();
    this.domCleanups = [];
    if (this.mdRenderChild) {
      this.removeChild(this.mdRenderChild);
      this.mdRenderChild = null;
    }
    this.rootEl.empty();
  }

  private attachDomIsolation(): void {
    const doc = this.rootEl.ownerDocument;

    // Capture-phase clipboard guard so CodeMirror / Obsidian editor never hijacks Cmd+C
    const onDocumentCopy = (e: ClipboardEvent) => {
      if (!this.rootEl.isConnected) return;
      const targetNode = e.target as Node | null;
      const targetInside = targetNode ? this.rootEl.contains(targetNode) : false;
      const selected = extractSelectionTextWithin(this.rootEl);
      if (!selected && !targetInside) return;
      if (!selected) return;

      e.clipboardData?.setData("text/plain", selected);
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
    };

    const stopOnly = (e: Event) => {
      e.stopPropagation();
    };

    const handleSelectAll = (e: KeyboardEvent): boolean => {
      if (!((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "a")) {
        return false;
      }
      const active = doc.activeElement as HTMLElement | null;
      if (
        active &&
        (active.tagName === "TEXTAREA" || active.tagName === "INPUT") &&
        this.rootEl.contains(active)
      ) {
        return false;
      }
      const target = e.target as HTMLElement | null;
      const msgScope =
        target?.closest(".blockmind-msg-body") ||
        target?.closest(".blockmind-msg") ||
        this.rootEl.querySelector(".blockmind-messages");
      if (!msgScope) return false;
      const sel = doc.defaultView?.getSelection();
      if (!sel) return false;
      const range = doc.createRange();
      range.selectNodeContents(msgScope);
      sel.removeAllRanges();
      sel.addRange(range);
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      return true;
    };

    const onDocumentKeyDown = (e: KeyboardEvent) => {
      if (!this.rootEl.isConnected) return;
      const target = e.target as Node | null;
      const active = doc.activeElement;
      const sel = doc.defaultView?.getSelection();
      const inside =
        (target && this.rootEl.contains(target)) ||
        (active && this.rootEl.contains(active)) ||
        Boolean(
          sel &&
            !sel.isCollapsed &&
            ((sel.anchorNode && this.rootEl.contains(sel.anchorNode)) ||
              (sel.focusNode && this.rootEl.contains(sel.focusNode)))
        );
      if (!inside) return;
      handleSelectAll(e);
    };

    const onKeyDown = (e: KeyboardEvent) => {
      e.stopPropagation();
      handleSelectAll(e);
    };

    doc.addEventListener("copy", onDocumentCopy, true);
    doc.addEventListener("keydown", onDocumentKeyDown, true);
    this.rootEl.addEventListener("copy", stopOnly);
    this.rootEl.addEventListener("cut", stopOnly);
    this.rootEl.addEventListener("paste", stopOnly);
    this.rootEl.addEventListener("mousedown", stopOnly);
    this.rootEl.addEventListener("pointerdown", stopOnly);
    this.rootEl.addEventListener("contextmenu", stopOnly);
    this.rootEl.addEventListener("dblclick", stopOnly);
    this.rootEl.addEventListener("keydown", onKeyDown);

    this.domCleanups.push(() => {
      doc.removeEventListener("copy", onDocumentCopy, true);
      doc.removeEventListener("keydown", onDocumentKeyDown, true);
      this.rootEl.removeEventListener("copy", stopOnly);
      this.rootEl.removeEventListener("cut", stopOnly);
      this.rootEl.removeEventListener("paste", stopOnly);
      this.rootEl.removeEventListener("mousedown", stopOnly);
      this.rootEl.removeEventListener("pointerdown", stopOnly);
      this.rootEl.removeEventListener("contextmenu", stopOnly);
      this.rootEl.removeEventListener("dblclick", stopOnly);
      this.rootEl.removeEventListener("keydown", onKeyDown);
    });
  }

  updateOptions(next: ThreadCardMountOptions): void {
    this.options = next;
    this.render();
  }

  /**
   * Lightweight update when document lines or stale state shift without destroying
   * the active widget DOM or user draft.
   */
  updateAnchorMetadata(
    block: ParsedBlock,
    isStale: boolean,
    recoveredByFingerprint: boolean
  ): void {
    const staleChanged = Boolean(this.options.isStale) !== Boolean(isStale);
    this.options.block = block;
    this.options.isStale = isStale;
    this.options.recoveredByFingerprint = recoveredByFingerprint;
    if (staleChanged) {
      this.render();
    }
  }

  private refreshFromStore(): void {
    if (this.options.threads.length > 0) {
      const blockId = this.options.threads[0].blockId;
      const latestThreads = this.threadManager
        .getThreadsForSource(this.options.sourcePath)
        .filter((t) => t.blockId === blockId);
      if (latestThreads.length > 0) {
        this.options.threads = latestThreads;
        this.options.ephemeral = undefined;
      }
    }
    this.render();
  }

  private getActiveThread(): ThreadDocument | undefined {
    return this.threadManager.getActiveBranchForBlock(
      this.options.sourcePath,
      this.options.threads
    );
  }

  private updateStreamingInPlace(threadId: string): void {
    const stream = this.threadManager.activeStreams.get(threadId);
    if (!stream) return;
    if (!this.streamingBodyEl) {
      this.render();
      return;
    }

    const msgContainer = this.rootEl.querySelector(
      ".blockmind-messages"
    ) as HTMLElement | null;
    const wasNearBottom = msgContainer
      ? msgContainer.scrollHeight -
          msgContainer.scrollTop -
          msgContainer.clientHeight <
        80
      : false;

    if (this.streamingToolsEl) {
      this.streamingToolsEl.empty();
      if (stream.toolTraces.length > 0) {
        this.renderToolTraces(this.streamingToolsEl, stream.toolTraces);
      }
    }
    if (this.streamingReasoningEl) {
      if (stream.reasoning.trim()) {
        this.streamingReasoningEl.removeClass("blockmind-hidden");
        const pre = this.streamingReasoningEl.querySelector(
          ".blockmind-reasoning-body"
        );
        if (pre) pre.textContent = stream.reasoning;
      }
    }
    if (this.streamingBodyEl) {
      this.streamingBodyEl.textContent = stream.text || "思考中...";
    }
    if (msgContainer && wasNearBottom) {
      msgContainer.scrollTop = msgContainer.scrollHeight;
    }
  }

  render(): void {
    const prevTextarea = this.rootEl.querySelector(
      "textarea.blockmind-input"
    ) as HTMLTextAreaElement | null;
    const hadFocus =
      prevTextarea && this.rootEl.ownerDocument.activeElement === prevTextarea;
    const prevSelStart = prevTextarea?.selectionStart ?? 0;
    const prevSelEnd = prevTextarea?.selectionEnd ?? 0;

    const prevMsgBox = this.rootEl.querySelector(
      ".blockmind-messages"
    ) as HTMLElement | null;
    const prevScrollTop = prevMsgBox?.scrollTop ?? 0;
    const wasAtBottom = prevMsgBox
      ? prevMsgBox.scrollHeight - prevMsgBox.scrollTop - prevMsgBox.clientHeight <
        80
      : true;

    if (this.mdRenderChild) {
      this.removeChild(this.mdRenderChild);
      this.mdRenderChild = null;
    }
    this.mdRenderChild = new Component();
    this.addChild(this.mdRenderChild);

    this.rootEl.empty();
    this.streamingBodyEl = null;
    this.streamingReasoningEl = null;
    this.streamingToolsEl = null;

    const activeThread = this.getActiveThread();
    const ephemeral = this.options.ephemeral;

    if (!activeThread && ephemeral) {
      this.currentStreamingKey = null;
      this.lastRenderedMessageCount = 0;
      this.renderExpandedCard(undefined, ephemeral);
      if (this.shouldAutoFocusOnOpen) {
        this.shouldAutoFocusOnOpen = false;
        const newTa = this.rootEl.querySelector(
          "textarea.blockmind-input"
        ) as HTMLTextAreaElement | null;
        if (newTa) {
          requestAnimationFrame(() => newTa.focus());
        }
      } else if (hadFocus) {
        const nextTa = this.rootEl.querySelector(
          "textarea.blockmind-input"
        ) as HTMLTextAreaElement | null;
        if (nextTa) {
          nextTa.focus();
          nextTa.setSelectionRange(prevSelStart, prevSelEnd);
        }
      }
      return;
    }

    if (!activeThread) return;

    const queuedQuote = this.threadManager.pendingQuotesByThread.get(
      activeThread.threadId
    );
    if (queuedQuote) {
      this.pendingQuote = queuedQuote;
      this.threadManager.pendingQuotesByThread.delete(activeThread.threadId);
    }

    const isExpanded =
      this.options.forceExpanded ||
      this.threadManager.isExpanded(activeThread.threadId) ||
      this.threadManager.activeStreams.has(activeThread.threadId);

    this.currentStreamingKey = activeThread.threadId;

    if (!isExpanded) {
      this.renderCollapsedPill(activeThread);
      return;
    }

    this.renderExpandedCard(activeThread, undefined);

    const nextMsgBox = this.rootEl.querySelector(
      ".blockmind-messages"
    ) as HTMLElement | null;
    const nextMsgCount = activeThread.messages.length;
    if (nextMsgBox) {
      if (
        nextMsgCount > this.lastRenderedMessageCount ||
        this.threadManager.activeStreams.has(activeThread.threadId) ||
        wasAtBottom
      ) {
        requestAnimationFrame(() => {
          nextMsgBox.scrollTop = nextMsgBox.scrollHeight;
        });
      } else {
        nextMsgBox.scrollTop = prevScrollTop;
      }
    }
    this.lastRenderedMessageCount = nextMsgCount;

    if (hadFocus) {
      const nextTa = this.rootEl.querySelector(
        "textarea.blockmind-input"
      ) as HTMLTextAreaElement | null;
      if (nextTa) {
        nextTa.focus();
        nextTa.setSelectionRange(prevSelStart, prevSelEnd);
      }
    }
  }

  private renderCollapsedPill(thread: ThreadDocument): void {
    const pill = this.rootEl.createDiv({ cls: "blockmind-pill" });
    pill.onclick = (e) => {
      if ((e.target as HTMLElement).closest("button")) return;
      this.threadManager.setExpanded(
        thread.threadId,
        true,
        this.options.sourcePath
      );
    };

    const left = pill.createDiv({ cls: "blockmind-pill-left" });
    left.createSpan({ text: "✦", cls: "blockmind-spark" });

    const turns = thread.messages.filter((m) => m.role === "user").length;
    const branchCount = this.options.threads.length;
    left.createSpan({
      text: branchCount > 1 ? `${turns} 轮 · ${branchCount} 分支` : `${turns} 轮`,
      cls: "blockmind-pill-count",
    });

    left.createSpan({
      text: MASTERY_LABELS[thread.mastery],
      cls: `blockmind-mastery-badge is-${thread.mastery}`,
    });

    if (thread.starred) {
      left.createSpan({ text: "★", cls: "blockmind-pill-star" });
    }
    if (this.options.isStale) {
      left.createSpan({
        text: "已更新",
        cls: "blockmind-stale-badge",
      });
    }

    const lastUser = [...thread.messages]
      .reverse()
      .find((m) => m.role === "user");
    if (lastUser) {
      left.createSpan({
        text: lastUser.content.replace(/\s+/g, " ").slice(0, 48),
        cls: "blockmind-pill-preview",
      });
    }

    const actions = pill.createDiv({ cls: "blockmind-pill-actions" });

    const expandBtn = actions.createEl("button", {
      text: "展开",
      cls: "blockmind-mini-btn",
    });
    expandBtn.onclick = (e) => {
      e.stopPropagation();
      this.threadManager.setExpanded(
        thread.threadId,
        true,
        this.options.sourcePath
      );
    };

    const sidebarBtn = actions.createEl("button", {
      text: "◫",
      cls: "blockmind-mini-btn",
      attr: { title: "在侧边栏打开" },
    });
    sidebarBtn.onclick = (e) => {
      e.stopPropagation();
      this.threadManager.pinToSidebar(thread.threadId);
    };
  }

  private renderExpandedCard(
    thread: ThreadDocument | undefined,
    ephemeral: EphemeralComposerState | undefined
  ): void {
    const settings = this.getSettings();
    const card = this.rootEl.createDiv({
      cls: "blockmind-card",
      attr: { tabindex: "-1" },
    });

    // Minimalist Header
    const header = card.createDiv({ cls: "blockmind-card-header" });
    const titleGroup = header.createDiv({ cls: "blockmind-header-left" });
    titleGroup.createSpan({ text: "✦", cls: "blockmind-card-brand" });

    if (ephemeral?.forkParent) {
      titleGroup.createSpan({
        text: `⑂ ${ephemeral.forkParent.label}`,
        cls: "blockmind-fork-badge",
      });
    } else if (thread && this.options.threads.length > 1) {
      const branchBar = titleGroup.createDiv({ cls: "blockmind-branch-tabs" });
      this.options.threads.forEach((branch, idx) => {
        const label =
          idx === 0
            ? "主线"
            : branch.forkSource?.branchLabel || `分支 ${idx}`;
        const btn = branchBar.createEl("button", {
          text: idx === 0 ? label : `⑂ ${label}`,
          cls:
            branch.threadId === thread.threadId
              ? "blockmind-branch-tab is-active"
              : "blockmind-branch-tab",
        });
        btn.onclick = () => {
          this.threadManager.setActiveBranch(
            this.options.sourcePath,
            branch.blockId,
            branch.threadId
          );
        };
      });
    }

    const controls = header.createDiv({ cls: "blockmind-header-controls" });

    if (thread) {
      const masterySelect = controls.createEl("select", {
        cls: `blockmind-select blockmind-mastery-select is-${thread.mastery}`,
        attr: { title: "掌握度" },
      });
      (Object.keys(MASTERY_LABELS) as MasteryStatus[]).forEach((status) => {
        const opt = masterySelect.createEl("option", {
          value: status,
          text: MASTERY_LABELS[status],
        });
        if (thread.mastery === status) opt.selected = true;
      });
      masterySelect.onchange = () => {
        void this.threadManager.setMastery(
          thread.threadId,
          masterySelect.value as MasteryStatus
        );
      };

      const starBtn = controls.createEl("button", {
        text: thread.starred ? "★" : "☆",
        cls: thread.starred
          ? "blockmind-icon-btn is-starred"
          : "blockmind-icon-btn",
        attr: { title: "星标对话" },
      });
      starBtn.onclick = () =>
        void this.threadManager.toggleThreadStar(thread.threadId);

      const lastProv = [...thread.messages]
        .reverse()
        .find((m) => m.provenance)?.provenance;
      if (lastProv) {
        const cacheRate =
          lastProv.promptTokens && lastProv.cacheReadTokens
            ? Math.min(
                100,
                Math.max(
                  0,
                  Math.round(
                    (lastProv.cacheReadTokens / lastProv.promptTokens) * 100
                  )
                )
              )
            : 0;
        const provBtn = controls.createEl("button", {
          text: cacheRate > 0 ? `缓存 ${cacheRate}%` : "ⓘ",
          cls: this.provenanceOpen
            ? "blockmind-mini-btn is-active"
            : "blockmind-mini-btn",
          attr: { title: "查看注入记忆、阶段缓存与引用来源" },
        });
        provBtn.onclick = () => {
          this.provenanceOpen = !this.provenanceOpen;
          this.render();
        };
      }

      if (!this.options.forceExpanded) {
        const pinBtn = controls.createEl("button", {
          text: "◫",
          cls: "blockmind-icon-btn",
          attr: { title: "在侧边栏打开" },
        });
        pinBtn.onclick = () => this.threadManager.pinToSidebar(thread.threadId);

        const collapseBtn = controls.createEl("button", {
          text: "−",
          cls: "blockmind-icon-btn",
          attr: { title: "收起" },
        });
        collapseBtn.onclick = () =>
          this.threadManager.setExpanded(
            thread.threadId,
            false,
            this.options.sourcePath
          );
      }

      const moreBtn = controls.createEl("button", {
        text: "⋯",
        cls: this.overflowOpen
          ? "blockmind-icon-btn is-active"
          : "blockmind-icon-btn",
        attr: { title: "更多操作与模型/记忆设置" },
      });
      moreBtn.onclick = () => {
        this.overflowOpen = !this.overflowOpen;
        this.deleteArmedUntil = 0;
        if (this.deleteResetTimer) {
          clearTimeout(this.deleteResetTimer);
          this.deleteResetTimer = null;
        }
        this.render();
      };
    } else if (ephemeral) {
      const cancelBtn = controls.createEl("button", {
        text: "×",
        cls: "blockmind-icon-btn",
        attr: { title: "关闭" },
      });
      cancelBtn.onclick = () => this.threadManager.closeEphemeralComposer();
    }

    // Overflow menu bar (rare controls & mode/model overrides tucked away cleanly)
    if (thread && this.overflowOpen) {
      const overflowBar = card.createDiv({ cls: "blockmind-overflow-bar" });
      const modeSelect = overflowBar.createEl("select", {
        cls: "blockmind-select",
        attr: { title: "记忆范围" },
      });
      (Object.keys(MEMORY_MODE_LABELS) as MemoryMode[]).forEach((mode) => {
        const opt = modeSelect.createEl("option", {
          value: mode,
          text: `记忆: ${MEMORY_MODE_LABELS[mode]}`,
        });
        if (thread.memoryMode === mode) opt.selected = true;
      });
      modeSelect.onchange = () => {
        void this.threadManager.setMemoryMode(
          thread.threadId,
          modeSelect.value as MemoryMode
        );
      };

      const modelSelect = overflowBar.createEl("select", {
        cls: "blockmind-select",
        attr: { title: "单段切换模型" },
      });
      const defaultModelKey = `${settings.chatModel.providerId}::${settings.chatModel.model}`;
      const defaultOpt = modelSelect.createEl("option", {
        value: "",
        text: `默认 (${settings.chatModel.model})`,
      });
      let matchedOverride =
        !thread.modelOverride || thread.modelOverride === defaultModelKey;
      if (matchedOverride) defaultOpt.selected = true;

      for (const p of settings.providers) {
        if (!p.apiKey && !isLocalhostBaseUrl(p.baseUrl)) {
          continue;
        }
        for (const m of p.models) {
          const val = `${p.id}::${m}`;
          if (val === defaultModelKey) continue;
          const opt = modelSelect.createEl("option", {
            value: val,
            text: m,
          });
          if (thread.modelOverride === val) {
            opt.selected = true;
            matchedOverride = true;
          }
        }
      }
      if (!matchedOverride && thread.modelOverride) {
        const staleLabel =
          thread.modelOverride.split("::").pop() || thread.modelOverride;
        const staleOpt = modelSelect.createEl("option", {
          value: thread.modelOverride,
          text: `${staleLabel} (未配置)`,
        });
        staleOpt.selected = true;
      }
      modelSelect.onchange = () => {
        void this.threadManager.setModelOverride(
          thread.threadId,
          modelSelect.value || undefined
        );
      };

      const bridgeOn =
        thread.bridgeEnabled ?? settings.learningProfile.enableBridgeByDefault;
      const bridgeToggleBtn = overflowBar.createEl("button", {
        text: bridgeOn ? "以旧带新: 开" : "以旧带新: 关",
        cls: bridgeOn
          ? "blockmind-mini-btn is-active"
          : "blockmind-mini-btn",
        attr: { title: "开启后新提问会自动检索本项目历史蒸馏知识卡以旧带新" },
      });
      bridgeToggleBtn.onclick = () => {
        void this.threadManager.setBridgeEnabled(thread.threadId, !bridgeOn);
      };

      const distillCardBtn = overflowBar.createEl("button", {
        text: "刷新知识卡",
        cls: "blockmind-mini-btn",
        attr: { title: "立即重新蒸馏该段落对话并写入项目知识库" },
      });
      distillCardBtn.onclick = () => {
        this.overflowOpen = false;
        void this.threadManager.distillThreadNow(thread.threadId);
      };

      if (thread.messages.length >= 6) {
        const compactBtn = overflowBar.createEl("button", {
          text: "压缩前文",
          cls: "blockmind-mini-btn",
        });
        compactBtn.onclick = () => {
          this.overflowOpen = false;
          void this.threadManager.compactThread(thread.threadId);
        };
      }

      const delBtn = overflowBar.createEl("button", {
        text: Date.now() < this.deleteArmedUntil ? "确认删除?" : "删除对话",
        cls:
          Date.now() < this.deleteArmedUntil
            ? "blockmind-mini-btn is-danger"
            : "blockmind-mini-btn",
      });
      delBtn.onclick = () => {
        if (Date.now() < this.deleteArmedUntil) {
          if (this.deleteResetTimer) {
            clearTimeout(this.deleteResetTimer);
            this.deleteResetTimer = null;
          }
          this.deleteArmedUntil = 0;
          this.overflowOpen = false;
          void this.threadManager.deleteThread(thread.threadId);
        } else {
          if (this.deleteResetTimer) {
            clearTimeout(this.deleteResetTimer);
          }
          this.deleteArmedUntil = Date.now() + 3000;
          this.deleteResetTimer = setTimeout(() => {
            this.deleteResetTimer = null;
            this.deleteArmedUntil = 0;
            if (this.rootEl.isConnected) this.render();
          }, 3050);
          this.render();
        }
      };
    }

    // Provenance Telemetry Panel
    if (thread && this.provenanceOpen) {
      const lastProv = [...thread.messages]
        .reverse()
        .find((m) => m.provenance)?.provenance;
      if (lastProv) {
        const provPanel = card.createDiv({ cls: "blockmind-provenance-panel" });
        const cachePct =
          lastProv.promptTokens && lastProv.cacheReadTokens
            ? `${Math.min(
                100,
                Math.max(
                  0,
                  Math.round(
                    (lastProv.cacheReadTokens / lastProv.promptTokens) * 100
                  )
                )
              )}% (${lastProv.cacheReadTokens}/${lastProv.promptTokens})`
            : "未触发或未返回";
        provPanel.createDiv({
          text: `记忆: ${MEMORY_MODE_LABELS[lastProv.effectiveMode]}${lastProv.degradedToStage ? " (自动阶段降级)" : ""} · 缓存: ${cachePct} · 前缀 ~${lastProv.prefixTokenEstimate} tok`,
        });
        if (
          lastProv.retrievedSources.length > 0 ||
          lastProv.toolSources.length > 0
        ) {
          const allSrc = Array.from(
            new Set([
              ...lastProv.retrievedSources.map((s) => s.path),
              ...lastProv.toolSources,
            ])
          );
          provPanel.createDiv({
            text: `引用来源: ${allSrc.join("、")}`,
          });
        }
      }
    }

    // Stale Paragraph Diff Notice
    if (thread && this.options.isStale) {
      const staleBar = card.createDiv({ cls: "blockmind-stale-banner" });
      staleBar.createSpan({
        text: "原段已修改（追问会自动同步最新内容）",
      });
      const toggleDiffBtn = staleBar.createEl("button", {
        text: this.stalePreviewOpen ? "隐藏旧原文" : "旧原文",
        cls: "blockmind-mini-btn",
      });
      toggleDiffBtn.onclick = () => {
        this.stalePreviewOpen = !this.stalePreviewOpen;
        this.render();
      };
      if (this.stalePreviewOpen) {
        const oldBox = card.createDiv({ cls: "blockmind-stale-old-box" });
        oldBox.createEl("strong", { text: "旧版本：" });
        oldBox.createSpan({ text: thread.blockExcerpt });
      }
    }

    // Messages List or Empty 4-Action Bar
    const msgList = card.createDiv({ cls: "blockmind-messages" });

    if (thread && thread.rollingSummary?.text) {
      const sumBox = msgList.createDiv({ cls: "blockmind-rolling-summary" });
      sumBox.createEl("strong", { text: "前文摘要：" });
      sumBox.createSpan({ text: thread.rollingSummary.text });
    }

    if (thread && thread.messages.length > 0) {
      for (const msg of thread.messages) {
        this.renderMessage(msgList, thread, msg);
      }
    } else {
      const emptyHint = msgList.createDiv({ cls: "blockmind-empty-hint" });
      if (this.options.forceExpanded) {
        const targetText =
          ephemeral?.block.cleanText || this.options.block.cleanText;
        emptyHint.createDiv({
          text: `${targetText.replace(/\s+/g, " ").slice(0, 100)}${targetText.length > 100 ? "..." : ""}`,
          cls: "blockmind-empty-excerpt",
        });
      }

      const chipRow = emptyHint.createDiv({ cls: "blockmind-quick-chips" });

      const chatChip = chipRow.createEl("button", {
        text: "Chat",
        cls: "blockmind-chip-btn is-accent",
        attr: { title: "聚焦输入框（按 Tab 可一键填入预制 Prompt）" },
      });
      chatChip.onclick = () => {
        const ta = card.querySelector(
          "textarea.blockmind-input"
        ) as HTMLTextAreaElement | null;
        ta?.focus();
      };

      const connectChip = chipRow.createEl("button", {
        text: "联系上文",
        cls: "blockmind-chip-btn",
      });
      connectChip.onclick = () => {
        void this.dispatchSend(CONNECT_CONTEXT_PROMPT);
      };

      const practiceChip = chipRow.createEl("button", {
        text: "练习",
        cls: "blockmind-chip-btn",
      });
      practiceChip.onclick = () => {
        void this.dispatchSend("", "quiz");
      };

      const forkChip = chipRow.createEl("button", {
        text: "Fork",
        cls: "blockmind-chip-btn",
      });
      forkChip.onclick = () => this.openStageForkPicker();
    }

    // Active Streaming Bubble
    const activeStream = thread
      ? this.threadManager.activeStreams.get(thread.threadId)
      : undefined;
    if (activeStream) {
      const streamRow = msgList.createDiv({
        cls: "blockmind-msg is-assistant is-streaming",
      });
      this.streamingToolsEl = streamRow.createDiv({ cls: "blockmind-tools-box" });
      if (activeStream.toolTraces.length > 0) {
        this.renderToolTraces(this.streamingToolsEl, activeStream.toolTraces);
      }

      this.streamingReasoningEl = streamRow.createDiv({
        cls: activeStream.reasoning.trim()
          ? "blockmind-reasoning-box"
          : "blockmind-reasoning-box blockmind-hidden",
      });
      this.streamingReasoningEl.createEl("div", {
        text: "思考过程…",
        cls: "blockmind-reasoning-title",
      });
      this.streamingReasoningEl.createDiv({
        text: activeStream.reasoning,
        cls: "blockmind-reasoning-body",
      });

      this.streamingBodyEl = streamRow.createDiv({
        cls: "blockmind-msg-body blockmind-streaming-text",
        text: activeStream.text || "思考中...",
      });
    }

    // Inline Error & 1-Click Retry Banner (when last reply failed)
    const errText = thread
      ? this.threadManager.lastErrorByThread.get(thread.threadId)
      : undefined;
    if (thread && errText && !activeStream) {
      const errBar = msgList.createDiv({ cls: "blockmind-error-banner" });
      errBar.createSpan({
        text: `生成失败：${errText}`,
        cls: "blockmind-error-text",
      });
      const errActions = errBar.createDiv({ cls: "blockmind-error-actions" });
      const retryBtn = errActions.createEl("button", {
        text: "重试",
        cls: "blockmind-mini-btn mod-cta",
      });
      retryBtn.onclick = () =>
        void this.threadManager.retryLastTurn(thread.threadId);
      const dismissBtn = errActions.createEl("button", {
        text: "移除提问",
        cls: "blockmind-mini-btn",
      });
      dismissBtn.onclick = () =>
        void this.threadManager.discardLastFailedUserMessage(thread.threadId);
    }

    // Composer Input Area
    this.renderComposer(card, thread, Boolean(activeStream));
  }

  private renderMessage(
    parent: HTMLElement,
    thread: ThreadDocument,
    msg: ThreadMessage
  ): void {
    const row = parent.createDiv({
      cls: `blockmind-msg is-${msg.role}`,
    });

    if (msg.role === "user") {
      if (msg.quote) {
        row.createDiv({
          text: msg.quote,
          cls: "blockmind-msg-quote",
        });
      }
      if (msg.references && msg.references.length > 0) {
        row.createDiv({
          text: `@引用 ${msg.references.length} 条问答`,
          cls: "blockmind-msg-ref-badge",
        });
      }
      row.createDiv({
        text: msg.content,
        cls: "blockmind-msg-user-text",
      });
      return;
    }

    if (msg.toolCalls && msg.toolCalls.length > 0) {
      const toolsBox = row.createDiv({ cls: "blockmind-tools-box" });
      this.renderToolTraces(toolsBox, msg.toolCalls);
    }

    if (msg.reasoning) {
      const details = row.createEl("details", {
        cls: "blockmind-reasoning-details",
      });
      details.createEl("summary", { text: "思考过程" });
      details.createDiv({
        text: msg.reasoning,
        cls: "blockmind-reasoning-body",
      });
    }

    const bodyEl = row.createDiv({
      cls: "blockmind-msg-body markdown-rendered",
    });
    void MarkdownRenderer.render(
      this.app,
      msg.content,
      bodyEl,
      this.options.sourcePath,
      this.mdRenderChild ?? this
    );
    bodyEl.addEventListener("click", (e) => {
      const link = (e.target as HTMLElement | null)?.closest(
        "a.internal-link"
      );
      if (!link) return;
      e.preventDefault();
      e.stopPropagation();
      const href =
        link.getAttribute("data-href") || link.getAttribute("href") || "";
      if (href) {
        void this.app.workspace.openLinkText(
          href,
          this.options.sourcePath,
          Keymap.isModEvent(e)
        );
      }
    });

    if (msg.suggestedMastery) {
      const masterySuggestion = row.createDiv({
        cls: "blockmind-mastery-eval-banner",
      });
      masterySuggestion.createSpan({
        text: `练习评估：「${MASTERY_LABELS[msg.suggestedMastery]}」（可在右上角手动调整）`,
      });
    }

    if (msg.provenance?.bridgedCards && msg.provenance.bridgedCards.length > 0) {
      const bridgeBar = row.createDiv({ cls: "blockmind-bridge-bar" });
      bridgeBar.createSpan({
        text: "关联旧知:",
        cls: "blockmind-bridge-label",
      });
      for (const bc of msg.provenance.bridgedCards) {
        const chip = bridgeBar.createEl("button", {
          text: bc.coreQuestion.replace(/\s+/g, " ").slice(0, 26),
          cls: "blockmind-bridge-link",
          attr: {
            title: `${bc.coreQuestion}${bc.sourcePath ? ` (${bc.sourcePath})` : ""}`,
          },
        });
        chip.onclick = () => {
          if (bc.sourcePath && bc.blockId) {
            void this.threadManager.jumpToBlock(
              bc.sourcePath,
              bc.blockId,
              bc.threadId
            );
          } else {
            this.threadManager.openKnowledgeTab(bc.cardId);
          }
        };
      }
    }

    const footer = row.createDiv({ cls: "blockmind-msg-actions" });
    if (msg.modelId) {
      footer.createSpan({
        text: msg.modelId.split("::").pop() || msg.modelId,
        cls: "blockmind-msg-model-tag",
      });
    }

    const copyBtn = footer.createEl("button", {
      text: "复制",
      cls: "blockmind-tiny-btn",
    });
    copyBtn.onclick = async () => {
      const ok = await copyTextWithFallback(
        msg.content,
        this.rootEl.ownerDocument
      );
      new Notice(ok ? "已复制回答内容。" : "复制失败，请手动选中后 Cmd+C。");
    };

    const starMsgBtn = footer.createEl("button", {
      text: msg.starred ? "★" : "☆",
      cls: msg.starred
        ? "blockmind-tiny-btn is-starred"
        : "blockmind-tiny-btn",
      attr: { title: "星标此条回答" },
    });
    starMsgBtn.onclick = () =>
      void this.threadManager.toggleMessageStar(thread.threadId, msg.id);

    const forkMsgBtn = footer.createEl("button", {
      text: "Fork",
      cls: "blockmind-tiny-btn",
      attr: { title: "从此条回答分叉新分支" },
    });
    forkMsgBtn.onclick = () =>
      void this.threadManager.forkFromMessage(thread.threadId, msg.id);

    const distillBtn = footer.createEl("button", {
      text: "沉淀",
      cls: "blockmind-tiny-btn",
      attr: { title: "沉淀回原笔记" },
    });
    distillBtn.onclick = () => {
      new DistillPreviewModal(
        this.app,
        msg.content,
        async (edited, style) => {
          await this.threadManager.distillMessageToNote(thread, edited, style);
        },
        isNotebookPath(this.options.sourcePath)
      ).open();
    };

    const memBtn = footer.createEl("button", {
      text: "记忆",
      cls: "blockmind-tiny-btn",
      attr: { title: "记入项目记忆 (_ai_memory.md)" },
    });
    memBtn.onclick = () => {
      const settings = this.getSettings();
      const firstLine =
        msg.content
          .split(/\r?\n/)
          .find((l) => l.trim().length > 0)
          ?.replace(/^#+\s*/, "")
          .slice(0, 220) || msg.content.slice(0, 220);
      new MemoryAppendModal(
        this.app,
        firstLine,
        settings.memoryFileName,
        async (text) => {
          const path = await this.threadManager.appendToProjectMemory(
            this.options.sourcePath,
            text
          );
          new Notice(`已写入项目记忆 ${path}`);
        }
      ).open();
    };
  }

  private renderToolTraces(
    container: HTMLElement,
    traces: ToolCallTrace[]
  ): void {
    const details = container.createEl("details", {
      cls: "blockmind-tool-details",
    });
    details.createEl("summary", {
      text: `已查阅项目笔记 (${traces.length})`,
    });
    const list = details.createEl("ul", { cls: "blockmind-tool-list" });
    for (const tc of traces) {
      list.createEl("li", { text: tc.summary });
    }
  }

  private renderComposer(
    card: HTMLElement,
    thread: ThreadDocument | undefined,
    isStreaming: boolean
  ): void {
    const settings = this.getSettings();
    const presets = settings.quickPrompts;
    if (this.activePresetIdx !== null && this.activePresetIdx >= presets.length) {
      this.activePresetIdx = null;
    }
    const composer = card.createDiv({ cls: "blockmind-composer" });

    if (this.pendingQuote || this.pendingRefs.length > 0) {
      const attachBar = composer.createDiv({ cls: "blockmind-attach-bar" });
      if (this.pendingQuote) {
        const qSnippet =
          this.pendingQuote.length > 36
            ? `${this.pendingQuote.slice(0, 36)}...`
            : this.pendingQuote;
        const qPill = attachBar.createSpan({
          text: `引用: "${qSnippet}" ×`,
          cls: "blockmind-attach-pill",
        });
        qPill.onclick = () => {
          this.pendingQuote = "";
          this.render();
        };
      }
      this.pendingRefs.forEach((ref, idx) => {
        const rPill = attachBar.createSpan({
          text: `@${ref.sourcePath.split("/").pop()} ×`,
          cls: "blockmind-attach-pill",
        });
        rPill.onclick = () => {
          this.pendingRefs.splice(idx, 1);
          this.render();
        };
      });
    }

    const lastMsg = thread?.messages[thread.messages.length - 1];
    const awaitingMasteryEval = Boolean(
      lastMsg &&
        lastMsg.role === "assistant" &&
        (lastMsg.masteryAction === "quiz" ||
          (lastMsg.isMasteryCheck && !lastMsg.suggestedMastery))
    );

    const firstPresetLabel = presets[0]?.label;
    const defaultPlaceholder = awaitingMasteryEval
      ? "写下你的理解以评估掌握度…"
      : firstPresetLabel
        ? `输入问题…（Tab 填入「${firstPresetLabel}」，Enter 发送）`
        : "输入问题…（Enter 发送，Shift+Enter 换行）";

    const textarea = composer.createEl("textarea", {
      cls: "blockmind-input",
      attr: {
        rows: "2",
        placeholder: defaultPlaceholder,
      },
    });
    textarea.value = this.draftText;

    const toolbar = composer.createDiv({ cls: "blockmind-composer-bar" });
    const leftTools = toolbar.createDiv({ cls: "blockmind-composer-left" });

    const refBtn = leftTools.createEl("button", {
      text: "@",
      cls: "blockmind-mini-btn",
      attr: { title: "引用其他段落历史问答" },
    });
    refBtn.onclick = () => {
      const candidates = this.threadManager
        .getAllThreads()
        .filter((t) => t.threadId !== thread?.threadId && t.messages.length > 0);
      if (candidates.length === 0) {
        new Notice("暂无其他段落的历史问答可供引用。");
        return;
      }
      const currentProjectId = resolveProjectForPath(
        this.options.sourcePath,
        settings
      ).id;
      new ReferencePickerModal(
        this.app,
        candidates,
        thread?.threadId,
        (picked) => {
          this.pendingRefs.push(picked);
          this.render();
        },
        currentProjectId
      ).open();
    };

    if (thread && thread.messages.length > 0) {
      const practiceBtn = leftTools.createEl("button", {
        text: "练习",
        cls: "blockmind-mini-btn",
        attr: { title: "出题检验掌握度" },
      });
      practiceBtn.onclick = () => {
        if (isStreaming || this.isSubmitting) return;
        void this.dispatchSend("", "quiz");
      };
    }

    let tabPillEl: HTMLButtonElement | null = null;
    const updateTabPillText = () => {
      if (!tabPillEl || presets.length === 0) return;
      if (this.activePresetIdx !== null && presets[this.activePresetIdx]) {
        const p = presets[this.activePresetIdx];
        tabPillEl.setText(
          presets.length > 1
            ? `Tab ↹ ${p.label} (${this.activePresetIdx + 1}/${presets.length})`
            : `Tab ↹ ${p.label}`
        );
        tabPillEl.addClass("is-active");
      } else {
        tabPillEl.setText(`Tab ↹ ${presets[0].label}`);
        tabPillEl.removeClass("is-active");
      }
    };

    const applyTabPreset = (): boolean => {
      if (presets.length === 0) return false;
      if (textarea.value.trim() === "") {
        this.activePresetIdx = 0;
        textarea.value = presets[0].prompt;
        this.draftText = textarea.value;
        textarea.setSelectionRange(textarea.value.length, textarea.value.length);
        updateTabPillText();
        return true;
      }
      if (
        this.activePresetIdx !== null &&
        textarea.value === presets[this.activePresetIdx]?.prompt
      ) {
        this.activePresetIdx = (this.activePresetIdx + 1) % presets.length;
        textarea.value = presets[this.activePresetIdx].prompt;
        this.draftText = textarea.value;
        textarea.setSelectionRange(textarea.value.length, textarea.value.length);
        updateTabPillText();
        return true;
      }
      return false;
    };

    if (presets.length > 0) {
      tabPillEl = leftTools.createEl("button", {
        text: `Tab ↹ ${presets[0].label}`,
        cls: "blockmind-tab-hint",
        attr: { title: "点击或按 Tab 键快速填入/切换预制 Prompt" },
      });
      updateTabPillText();
      tabPillEl.onclick = () => {
        applyTabPreset();
        textarea.focus();
      };
    }

    const clearExternalDomSelection = () => {
      const sel = this.rootEl.ownerDocument.defaultView?.getSelection();
      if (!sel || sel.rangeCount === 0) return;
      const inside =
        (sel.anchorNode && this.rootEl.contains(sel.anchorNode)) ||
        (sel.focusNode && this.rootEl.contains(sel.focusNode));
      if (!inside) {
        sel.removeAllRanges();
      }
    };

    textarea.onmousedown = clearExternalDomSelection;
    textarea.onfocus = clearExternalDomSelection;

    textarea.oninput = () => {
      this.draftText = textarea.value;
      if (
        this.activePresetIdx !== null &&
        textarea.value !== presets[this.activePresetIdx]?.prompt
      ) {
        this.activePresetIdx = null;
        updateTabPillText();
      }
    };

    textarea.onkeydown = (e) => {
      e.stopPropagation();
      const isComposing = e.isComposing || e.keyCode === 229;

      if (
        e.key === "Tab" &&
        !e.shiftKey &&
        !e.metaKey &&
        !e.ctrlKey &&
        !e.altKey &&
        !isComposing
      ) {
        if (applyTabPreset()) {
          e.preventDefault();
        }
        return;
      }

      if (e.key === "Escape" && !isComposing) {
        if (!textarea.value.trim()) {
          if (!thread && this.options.ephemeral) {
            e.preventDefault();
            this.threadManager.closeEphemeralComposer();
          } else if (thread && !this.options.forceExpanded) {
            e.preventDefault();
            this.threadManager.setExpanded(
              thread.threadId,
              false,
              this.options.sourcePath
            );
          }
        }
        return;
      }

      if (e.key === "Enter" && !e.shiftKey && !isComposing) {
        e.preventDefault();
        if (isStreaming || this.isSubmitting) return;
        const text = textarea.value.trim();
        if (!text) return;
        void this.dispatchSend(
          text,
          awaitingMasteryEval ? "evaluate" : undefined
        );
      }
    };

    const rightTools = toolbar.createDiv({ cls: "blockmind-composer-right" });
    if (isStreaming && thread) {
      const stopBtn = rightTools.createEl("button", {
        text: "停止",
        cls: "blockmind-send-btn is-stop",
      });
      stopBtn.onclick = () => this.threadManager.stopStreaming(thread.threadId);
    } else {
      if (awaitingMasteryEval) {
        const evalBtn = rightTools.createEl("button", {
          text: "评估",
          cls: "blockmind-send-btn is-accent",
          attr: { title: "提交回答并由 AI 评估掌握度" },
        });
        evalBtn.onclick = () => {
          const text = textarea.value.trim();
          if (!text) {
            new Notice("请先输入你的回答再提交评估。");
            return;
          }
          void this.dispatchSend(text, "evaluate");
        };
      }

      const sendBtn = rightTools.createEl("button", {
        text: "发送",
        cls: "blockmind-send-btn mod-cta",
        attr: awaitingMasteryEval
          ? { title: "作为普通追问发送（不触发掌握度评估）" }
          : undefined,
      });
      sendBtn.onclick = () => {
        const text = textarea.value.trim();
        if (!text) return;
        void this.dispatchSend(text);
      };
    }
  }

  private openStageForkPicker(): void {
    const settings = this.getSettings();
    const project = resolveProjectForPath(this.options.sourcePath, settings);
    const allInProject = this.threadManager
      .getAllThreads()
      .filter((t) => t.projectId === project.id && t.messages.length > 0);

    if (allInProject.length === 0) {
      new Notice("当前项目中还没有可用于 Fork 的历史对话。");
      return;
    }

    new StageForkPickerModal(this.app, allInProject, (picked) => {
      const lastMsg = picked.messages[picked.messages.length - 1];
      this.threadManager.openEphemeralComposer(
        this.options.sourcePath,
        this.options.block,
        {
          initialQuote: this.pendingQuote,
          forkParent: {
            threadId: picked.threadId,
            messageId: lastMsg?.id,
            label: picked.blockExcerpt.slice(0, 24),
          },
        }
      );
    }).open();
  }

  private async dispatchSend(
    text: string,
    masteryAction?: MasteryCheckAction
  ): Promise<void> {
    if (this.isSubmitting) return;
    this.isSubmitting = true;
    const activeThread = this.getActiveThread();
    const quoteToSend = this.pendingQuote;
    const refsToSend = this.pendingRefs.slice();
    const prevDraft = this.draftText;
    const forkParent = !activeThread
      ? this.options.ephemeral?.forkParent
      : undefined;

    this.draftText = "";
    this.activePresetIdx = null;
    this.pendingQuote = "";
    this.pendingRefs = [];
    const domTa = this.rootEl.querySelector(
      "textarea.blockmind-input"
    ) as HTMLTextAreaElement | null;
    if (domTa) domTa.value = "";

    try {
      const saved = await this.threadManager.sendMessage({
        sourcePath: this.options.sourcePath,
        block: this.options.block,
        existingThreadId: activeThread?.threadId,
        userText: text,
        quote: quoteToSend,
        references: refsToSend,
        masteryAction,
        forkParent,
      });

      // Preserve user draft if pre-flight check aborted before sending
      if (!saved) {
        this.draftText = prevDraft || text;
        this.pendingQuote = quoteToSend;
        this.pendingRefs = refsToSend;
        this.render();
      }
    } catch (err) {
      this.draftText = prevDraft || text;
      this.pendingQuote = quoteToSend;
      this.pendingRefs = refsToSend;
      this.render();
      new Notice(
        `发送失败：${err instanceof Error ? err.message : String(err)}`
      );
    } finally {
      this.isSubmitting = false;
    }
  }
}

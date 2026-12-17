import { App, MarkdownView, Notice, TFile, WorkspaceLeaf } from "obsidian";
import {
  distillToNote,
  ensureBlockAnchor,
  resolveThreadsForDocument,
} from "../anchor/blockAnchorEngine";
import { parseMarkdownBlocks } from "../anchor/blockParser";
import { ChatOrchestrator, MasteryCheckAction } from "../llm/orchestrator";
import { DistillService } from "../knowledge/distillService";
import { KnowledgeStore } from "../knowledge/knowledgeStore";
import {
  appendProjectMemoryEntry,
  resolveProjectForPath,
} from "../memory/projectResolver";
import {
  isNotebookPath,
  parseDocumentBlocks,
  sanitizeCellAnchorId,
} from "../notebook/notebookParser";
import { SidecarStore } from "../storage/sidecarStore";
import type {
  ForkSource,
  KnowledgeCard,
  MasteryStatus,
  MemoryMode,
  ParsedBlock,
  PluginSettings,
  ThreadDocument,
  ThreadMessage,
  ThreadReference,
  ToolCallTrace,
} from "../types/models";
import { generateMessageId, generateThreadId } from "../utils/id";

export type ThreadManagerEvent =
  | "threads-changed"
  | "stream-updated"
  | "ui-state-changed"
  | "knowledge-changed";

export interface EphemeralComposerState {
  nonce: number;
  sourcePath: string;
  blockKey: string;
  block: ParsedBlock;
  initialQuote?: string;
  forkParent?: {
    threadId: string;
    messageId?: string;
    label: string;
  };
}

export interface ActiveStreamState {
  abortController: AbortController;
  text: string;
  reasoning: string;
  toolTraces: ToolCallTrace[];
}

export function getEphemeralBlockKey(block: ParsedBlock): string {
  return block.blockId
    ? `id:${block.blockId}`
    : `hash:${block.contentHash}:${block.startLine}`;
}

/**
 * Central state coordinator for per-block threads, lazy `+` ephemeral composer,
 * branching/cross-block forks, streaming lifecycle, mastery checks, and distillation.
 */
export class ThreadManager {
  private listeners = new Map<
    ThreadManagerEvent,
    Set<(payload?: Record<string, unknown>) => void>
  >();

  public readonly expandedThreads = new Set<string>();
  public readonly activeBranchByBlock = new Map<string, string>();
  public readonly activeStreams = new Map<string, ActiveStreamState>();
  public readonly lastErrorByThread = new Map<string, string>();
  private readonly inFlightLocks = new Set<string>();
  private ephemeralNonce = 0;
  public ephemeralComposer: EphemeralComposerState | null = null;
  public pinnedThreadId: string | null = null;
  public pendingSidebarTab: "pinned" | "knowledge" | null = null;
  public pendingKnowledgeCardId: string | null = null;
  public readonly pendingQuotesByThread = new Map<string, string>();
  private openSidebarHandler?: () => void;

  constructor(
    private app: App,
    private sidecarStore: SidecarStore,
    private orchestrator: ChatOrchestrator,
    private getSettings: () => PluginSettings,
    private knowledgeStore?: KnowledgeStore,
    private distillService?: DistillService
  ) {
    if (this.knowledgeStore) {
      this.knowledgeStore.onChange((projectId) => {
        this.emit("knowledge-changed", { projectId });
      });
    }
  }

  on(
    event: ThreadManagerEvent,
    cb: (payload?: Record<string, unknown>) => void
  ): () => void {
    let set = this.listeners.get(event);
    if (!set) {
      set = new Set();
      this.listeners.set(event, set);
    }
    set.add(cb);
    return () => {
      set?.delete(cb);
    };
  }

  private emit(
    event: ThreadManagerEvent,
    payload?: Record<string, unknown>
  ): void {
    const set = this.listeners.get(event);
    if (!set) return;
    for (const cb of set) {
      try {
        cb(payload);
      } catch (err) {
        console.error("[BlockMind] Listener error:", err);
      }
    }
  }

  notifyExternalChange(sourcePath?: string): void {
    this.emit("threads-changed", { sourcePath });
    this.emit("ui-state-changed", { sourcePath });
  }

  getThreadsForSource(sourcePath: string): ThreadDocument[] {
    return this.sidecarStore.getThreadsForSource(sourcePath);
  }

  getThread(threadId: string): ThreadDocument | undefined {
    return this.sidecarStore.getThread(threadId);
  }

  getAllThreads(): ThreadDocument[] {
    return this.sidecarStore.getAllThreads();
  }

  getActiveBranchForBlock(
    sourcePath: string,
    threads: ThreadDocument[]
  ): ThreadDocument | undefined {
    if (threads.length === 0) return undefined;
    const key = `${sourcePath}::${threads[0].blockId}`;
    const selectedId = this.activeBranchByBlock.get(key);
    if (selectedId) {
      const match = threads.find((t) => t.threadId === selectedId);
      if (match) return match;
    }
    return threads[0];
  }

  setActiveBranch(sourcePath: string, blockId: string, threadId: string): void {
    this.activeBranchByBlock.set(`${sourcePath}::${blockId}`, threadId);
    this.expandedThreads.add(threadId);
    this.emit("ui-state-changed", { sourcePath, threadId });
  }

  isExpanded(threadId: string): boolean {
    return this.expandedThreads.has(threadId);
  }

  setExpanded(threadId: string, expanded: boolean, sourcePath?: string): void {
    if (expanded) {
      this.expandedThreads.add(threadId);
    } else {
      this.expandedThreads.delete(threadId);
    }
    this.emit("ui-state-changed", { sourcePath, threadId });
  }

  toggleExpanded(threadId: string, sourcePath?: string): void {
    this.setExpanded(threadId, !this.isExpanded(threadId), sourcePath);
  }

  setOpenSidebarHandler(handler: () => void): void {
    this.openSidebarHandler = handler;
  }

  pinToSidebar(threadId: string | null): void {
    this.pinnedThreadId = threadId;
    if (threadId) {
      this.expandedThreads.add(threadId);
      this.pendingSidebarTab = "pinned";
      this.openSidebarHandler?.();
    } else if (this.pendingSidebarTab === "pinned") {
      this.pendingSidebarTab = null;
    }
    this.emit("ui-state-changed", {
      threadId,
      sidebarAction: threadId ? "pin" : "unpin",
    });
  }

  openKnowledgeTab(cardId?: string): void {
    this.pendingSidebarTab = "knowledge";
    this.pendingKnowledgeCardId = cardId ?? null;
    this.openSidebarHandler?.();
    this.emit("ui-state-changed", {
      sidebarAction: "knowledge",
      sidebarTab: "knowledge",
      cardId,
    });
  }

  consumePendingSidebarIntent(): {
    tab: "pinned" | "knowledge" | null;
    cardId: string | null;
  } {
    const intent = {
      tab: this.pendingSidebarTab,
      cardId: this.pendingKnowledgeCardId,
    };
    this.pendingSidebarTab = null;
    this.pendingKnowledgeCardId = null;
    return intent;
  }

  dispose(): void {
    for (const active of this.activeStreams.values()) {
      active.abortController.abort();
    }
    this.activeStreams.clear();
    this.inFlightLocks.clear();
    this.pendingQuotesByThread.clear();
    this.listeners.clear();
  }

  /**
   * Opens a zero-cost ephemeral composer directly beneath a block on `+` click.
   * Does NOT modify the source Markdown file until the user actually sends a message.
   */
  openEphemeralComposer(
    sourcePath: string,
    block: ParsedBlock,
    opts?: {
      initialQuote?: string;
      forkParent?: EphemeralComposerState["forkParent"];
    }
  ): void {
    let existingThreads = block.blockId
      ? this.sidecarStore.getThreadsForBlock(sourcePath, block.blockId)
      : [];

    // Also detect fingerprint-recovered threads when block has no ^id yet
    if (existingThreads.length === 0 && !opts?.forkParent) {
      const allSource = this.sidecarStore.getThreadsForSource(sourcePath);
      if (allSource.length > 0) {
        const { attached } = resolveThreadsForDocument("", allSource, sourcePath, [
          block,
        ]);
        const matched = attached.find((a) => a.block.startLine === block.startLine);
        if (matched) {
          existingThreads = matched.threads;
        }
      }
    }

    if (existingThreads.length > 0 && !opts?.forkParent) {
      const active =
        this.getActiveBranchForBlock(sourcePath, existingThreads) ??
        existingThreads[0];
      this.expandedThreads.add(active.threadId);
      if (opts?.initialQuote?.trim()) {
        this.pendingQuotesByThread.set(
          active.threadId,
          opts.initialQuote.trim()
        );
      }
      this.ephemeralComposer = null;
      this.emit("ui-state-changed", { sourcePath, threadId: active.threadId });
      return;
    }

    this.ephemeralComposer = {
      nonce: ++this.ephemeralNonce,
      sourcePath,
      blockKey: getEphemeralBlockKey(block),
      block,
      initialQuote: opts?.initialQuote,
      forkParent: opts?.forkParent,
    };
    this.emit("ui-state-changed", { sourcePath });
  }

  closeEphemeralComposer(): void {
    if (!this.ephemeralComposer) return;
    const path = this.ephemeralComposer.sourcePath;
    this.ephemeralComposer = null;
    this.emit("ui-state-changed", { sourcePath: path });
  }

  stopStreaming(threadId: string): void {
    const active = this.activeStreams.get(threadId);
    if (active) {
      active.abortController.abort();
    }
  }

  /**
   * Sends a message (or runs a mastery check) inside an existing or brand-new block thread.
   * Lazily writes `^ai-xxxxxx` to the source note only when sending on an unanchored block.
   */
  async sendMessage(params: {
    sourcePath: string;
    block: ParsedBlock;
    existingThreadId?: string;
    userText: string;
    quote?: string;
    references?: ThreadReference[];
    masteryAction?: MasteryCheckAction;
    forkParent?: EphemeralComposerState["forkParent"];
  }): Promise<ThreadDocument | null> {
    const file = this.app.vault.getAbstractFileByPath(params.sourcePath);
    if (!(file instanceof TFile)) {
      throw new Error(`找不到源笔记文件: ${params.sourcePath}`);
    }

    const lockKey =
      params.existingThreadId ||
      `${params.sourcePath}::${getEphemeralBlockKey(params.block)}`;
    if (this.inFlightLocks.has(lockKey)) {
      new Notice("当前对话正在生成中，请稍候。");
      return null;
    }

    const settings = this.getSettings();
    const project = resolveProjectForPath(params.sourcePath, settings);

    let thread = params.existingThreadId
      ? this.sidecarStore.getThread(params.existingThreadId)
      : undefined;

    try {
      this.orchestrator.preflightCheck(thread?.modelOverride);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (thread) {
        this.lastErrorByThread.set(thread.threadId, msg);
        this.emit("threads-changed", {
          sourcePath: params.sourcePath,
          threadId: thread.threadId,
        });
      }
      new Notice(msg, 6000);
      return null;
    }

    this.inFlightLocks.add(lockKey);
    try {
      let liveBlock = params.block;
      if (!thread) {
        const anchored = await ensureBlockAnchor(this.app, file, params.block);
        liveBlock = anchored.block;
        const existingIds = new Set(
          this.sidecarStore.getAllThreads().map((t) => t.threadId)
        );
        const threadId = generateThreadId(existingIds);
        const now = new Date().toISOString();

        let initialMessages: ThreadMessage[] = [];
        let forkSource: ForkSource | undefined;

        if (params.forkParent) {
          const parent = this.sidecarStore.getThread(params.forkParent.threadId);
          if (parent) {
            let sliceEnd = parent.messages.length;
            if (params.forkParent.messageId) {
              const idx = parent.messages.findIndex(
                (m) => m.id === params.forkParent!.messageId
              );
              if (idx >= 0) sliceEnd = idx + 1;
            }
            initialMessages = parent.messages
              .slice(0, sliceEnd)
              .map((m) => ({ ...m }));
            forkSource = {
              type: "thread",
              stageKey: parent.forkSource?.stageKey || "",
              stageHash: parent.forkSource?.stageHash || "",
              parentThreadId: parent.threadId,
              parentMessageId: params.forkParent.messageId,
              branchLabel: params.forkParent.label,
            };
          }
        }

        thread = {
          schema: "blockmind-thread/v1",
          threadId,
          blockId: anchored.blockId,
          sourcePath: params.sourcePath,
          projectId: project.id,
          headingPath: liveBlock.headingPath,
          blockType: liveBlock.type,
          blockExcerpt: liveBlock.cleanText.slice(0, 260),
          blockHash: liveBlock.contentHash,
          blockFingerprint: liveBlock.fingerprint,
          memoryMode: settings.defaultMemoryMode,
          mastery: "unassessed",
          starred: false,
          forkSource,
          createdAt: now,
          updatedAt: now,
          messages: initialMessages,
        };

        this.ephemeralComposer = null;
        this.activeBranchByBlock.set(
          `${params.sourcePath}::${thread.blockId}`,
          thread.threadId
        );
        this.expandedThreads.add(thread.threadId);
      }

      const displayUserText =
        params.masteryAction === "quiz" && !params.userText.trim()
          ? "请针对这段内容出题考考我，检验是否真正掌握。"
          : params.userText.trim();

      const userMsg: ThreadMessage = {
        id: generateMessageId(),
        role: "user",
        content: displayUserText,
        createdAt: new Date().toISOString(),
        quote: params.quote?.trim() || undefined,
        references:
          params.references && params.references.length > 0
            ? params.references
            : undefined,
        isMasteryCheck: Boolean(params.masteryAction),
        masteryAction: params.masteryAction,
      };

      const historyBeforeUser = thread.messages.slice();
      thread.messages.push(userMsg);
      this.lastErrorByThread.delete(thread.threadId);
      await this.sidecarStore.saveThread(thread);
      this.emit("threads-changed", {
        sourcePath: params.sourcePath,
        threadId: thread.threadId,
      });

      return await this.executeTurnOnThread(
        thread,
        file,
        liveBlock,
        historyBeforeUser,
        userMsg,
        params.masteryAction
      );
    } finally {
      this.inFlightLocks.delete(lockKey);
    }
  }

  /**
   * Retries the last unanswered user message in a failed thread without creating duplicates.
   */
  async retryLastTurn(threadId: string): Promise<ThreadDocument | null> {
    const thread = this.sidecarStore.getThread(threadId);
    if (!thread || thread.messages.length === 0) return null;
    if (this.inFlightLocks.has(threadId)) return thread;

    const lastMsg = thread.messages[thread.messages.length - 1];
    if (lastMsg.role !== "user") return thread;

    const file = this.app.vault.getAbstractFileByPath(thread.sourcePath);
    if (!(file instanceof TFile)) {
      new Notice(`找不到源笔记文件: ${thread.sourcePath}`);
      return null;
    }

    try {
      this.orchestrator.preflightCheck(thread.modelOverride);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.lastErrorByThread.set(threadId, msg);
      this.emit("threads-changed", {
        sourcePath: thread.sourcePath,
        threadId,
      });
      new Notice(msg, 6000);
      return thread;
    }

    this.inFlightLocks.add(threadId);
    try {
      this.lastErrorByThread.delete(threadId);
      this.emit("ui-state-changed", {
        sourcePath: thread.sourcePath,
        threadId,
      });
      const historyBeforeUser = thread.messages.slice(0, -1);
      const raw = await this.app.vault.cachedRead(file);
      const blocks = parseDocumentBlocks(thread.sourcePath, raw);
      const fallbackBlock: ParsedBlock = {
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
      const liveBlock =
        blocks.find((b) => b.blockId === thread.blockId) || fallbackBlock;

      const masteryAction: MasteryCheckAction | undefined =
        lastMsg.masteryAction ??
        (lastMsg.isMasteryCheck
          ? lastMsg.content.includes("出题")
            ? "quiz"
            : "evaluate"
          : undefined);

      return await this.executeTurnOnThread(
        thread,
        file,
        liveBlock,
        historyBeforeUser,
        lastMsg,
        masteryAction
      );
    } finally {
      this.inFlightLocks.delete(threadId);
    }
  }

  async discardLastFailedUserMessage(threadId: string): Promise<void> {
    const thread = this.sidecarStore.getThread(threadId);
    if (!thread) return;
    this.lastErrorByThread.delete(threadId);
    if (
      thread.messages.length > 0 &&
      thread.messages[thread.messages.length - 1].role === "user"
    ) {
      thread.messages.pop();
    }
    if (thread.messages.length === 0) {
      await this.deleteThread(threadId);
      return;
    }
    await this.sidecarStore.saveThread(thread);
    this.emit("threads-changed", {
      sourcePath: thread.sourcePath,
      threadId,
    });
  }

  private async executeTurnOnThread(
    thread: ThreadDocument,
    file: TFile,
    liveBlock: ParsedBlock,
    historyBeforeUser: ThreadMessage[],
    userMsg: ThreadMessage,
    masteryAction?: MasteryCheckAction
  ): Promise<ThreadDocument> {
    const threadSnapshotForLlm: ThreadDocument = {
      ...thread,
      messages: historyBeforeUser,
    };

    const sourceContent = await this.app.vault.cachedRead(file);
    const allBlocks = parseDocumentBlocks(thread.sourcePath, sourceContent);
    const matchedLiveBlock =
      allBlocks.find((b) => b.blockId === thread.blockId) ||
      allBlocks.find((b) => b.contentHash === liveBlock.contentHash) ||
      liveBlock;

    const abortController = new AbortController();
    const streamState: ActiveStreamState = {
      abortController,
      text: "",
      reasoning: "",
      toolTraces: [],
    };
    this.activeStreams.set(thread.threadId, streamState);
    this.emit("ui-state-changed", {
      sourcePath: thread.sourcePath,
      threadId: thread.threadId,
    });
    this.emit("stream-updated", { threadId: thread.threadId });

    try {
      const result = await this.orchestrator.runTurn({
        sourcePath: thread.sourcePath,
        sourceContent,
        allBlocks,
        targetBlock: matchedLiveBlock,
        existingThread: threadSnapshotForLlm,
        userQuestion: userMsg.content,
        selectedQuote: userMsg.quote,
        explicitReferences: userMsg.references,
        masteryAction,
        signal: abortController.signal,
        onTextDelta: (fullText) => {
          streamState.text = fullText;
          this.emit("stream-updated", { threadId: thread.threadId });
        },
        onReasoningDelta: (fullReasoning) => {
          streamState.reasoning = fullReasoning;
          this.emit("stream-updated", { threadId: thread.threadId });
        },
        onToolUpdate: (traces) => {
          streamState.toolTraces = traces;
          this.emit("stream-updated", { threadId: thread.threadId });
        },
      });

      const assistantMsg: ThreadMessage = {
        id: generateMessageId(),
        role: "assistant",
        content: result.content || "(无输出)",
        reasoning: result.reasoning,
        createdAt: new Date().toISOString(),
        modelId: result.modelId,
        toolCalls: result.toolCalls.length > 0 ? result.toolCalls : undefined,
        provenance: result.provenance,
        isMasteryCheck: Boolean(masteryAction),
        masteryAction,
        suggestedMastery: result.suggestedMastery,
      };

      thread.messages.push(assistantMsg);

      if (!thread.forkSource) {
        thread.forkSource = {
          type: "stage",
          stageKey: result.stageKey,
          stageHash: result.stageHash,
        };
      }
      thread.headingPath = matchedLiveBlock.headingPath;
      thread.blockExcerpt = matchedLiveBlock.cleanText.slice(0, 260);
      thread.blockHash = matchedLiveBlock.contentHash;
      thread.blockFingerprint = matchedLiveBlock.fingerprint;

      if (result.suggestedMastery) {
        thread.mastery = result.suggestedMastery;
      }

      this.lastErrorByThread.delete(thread.threadId);
      await this.sidecarStore.saveThread(thread);
      if (result.suggestedMastery) {
        void this.knowledgeStore?.syncMasteryForThread(
          thread.threadId,
          result.suggestedMastery
        );
      }
      this.distillService?.scheduleDistillThread(
        thread,
        result.provenance.bridgedCards
      );
      return thread;
    } catch (err) {
      const isAbort =
        err instanceof Error && err.name === "AbortError";
      if (isAbort && streamState.text.trim()) {
        thread.messages.push({
          id: generateMessageId(),
          role: "assistant",
          content: `${streamState.text.trim()}\n\n*(已手动停止生成)*`,
          reasoning: streamState.reasoning.trim() || undefined,
          createdAt: new Date().toISOString(),
          toolCalls:
            streamState.toolTraces.length > 0
              ? streamState.toolTraces
              : undefined,
        });
        await this.sidecarStore.saveThread(thread);
      } else if (isAbort) {
        this.lastErrorByThread.set(
          thread.threadId,
          "已手动停止生成（未产生回复）"
        );
      } else {
        const msg = err instanceof Error ? err.message : String(err);
        this.lastErrorByThread.set(thread.threadId, msg);
        new Notice(`BlockMind 生成失败: ${msg}`, 6000);
      }
      return thread;
    } finally {
      this.activeStreams.delete(thread.threadId);
      this.emit("threads-changed", {
        sourcePath: thread.sourcePath,
        threadId: thread.threadId,
      });
      this.emit("stream-updated", { threadId: thread.threadId });
    }
  }

  /**
   * Intra-block Copy-on-Fork: creates a new independent branch anchored to the same blockId,
   * preserving conversation history up to `messageId`.
   */
  async forkFromMessage(
    threadId: string,
    messageId: string,
    branchLabel?: string
  ): Promise<ThreadDocument | null> {
    const parent = this.sidecarStore.getThread(threadId);
    if (!parent) return null;

    const idx = parent.messages.findIndex((m) => m.id === messageId);
    const sliceEnd = idx >= 0 ? idx + 1 : parent.messages.length;
    const existingIds = new Set(
      this.sidecarStore.getAllThreads().map((t) => t.threadId)
    );
    const siblings = this.sidecarStore.getThreadsForBlock(
      parent.sourcePath,
      parent.blockId
    );
    const label = branchLabel || `分支 ${siblings.length}`;
    const now = new Date().toISOString();

    const forked: ThreadDocument = {
      ...parent,
      threadId: generateThreadId(existingIds),
      forkSource: {
        type: "thread",
        stageKey: parent.forkSource?.stageKey || "",
        stageHash: parent.forkSource?.stageHash || "",
        parentThreadId: parent.threadId,
        parentMessageId: messageId,
        branchLabel: label,
      },
      createdAt: now,
      updatedAt: now,
      messages: parent.messages.slice(0, sliceEnd).map((m) => ({ ...m })),
    };

    await this.sidecarStore.saveThread(forked);
    this.activeBranchByBlock.set(
      `${forked.sourcePath}::${forked.blockId}`,
      forked.threadId
    );
    this.expandedThreads.add(forked.threadId);
    this.emit("threads-changed", {
      sourcePath: forked.sourcePath,
      threadId: forked.threadId,
    });
    return forked;
  }

  async setMastery(threadId: string, mastery: MasteryStatus): Promise<void> {
    const thread = this.sidecarStore.getThread(threadId);
    if (!thread) return;
    thread.mastery = mastery;
    await this.sidecarStore.saveThread(thread);
    await this.knowledgeStore?.syncMasteryForThread(threadId, mastery);
    this.emit("threads-changed", {
      sourcePath: thread.sourcePath,
      threadId,
    });
  }

  async setBridgeEnabled(threadId: string, enabled: boolean): Promise<void> {
    const thread = this.sidecarStore.getThread(threadId);
    if (!thread) return;
    thread.bridgeEnabled = enabled;
    await this.sidecarStore.saveThread(thread);
    this.emit("threads-changed", {
      sourcePath: thread.sourcePath,
      threadId,
    });
  }

  async distillThreadNow(threadId: string): Promise<KnowledgeCard | null> {
    const thread = this.sidecarStore.getThread(threadId);
    if (!thread || !this.distillService) return null;
    const card = await this.distillService.distillThreadNow(thread, {
      allowExtractiveFallback: true,
      force: true,
    });
    if (card) {
      new Notice("已更新该段落的知识蒸馏卡。");
    } else {
      new Notice("当前对话内容不足，暂未生成知识卡。");
    }
    return card;
  }

  async updateKnowledgeCard(card: KnowledgeCard): Promise<void> {
    if (!this.knowledgeStore) return;
    await this.knowledgeStore.saveCard(card);
    if (card.threadId) {
      const thread = this.sidecarStore.getThread(card.threadId);
      if (thread && thread.mastery !== card.mastery) {
        thread.mastery = card.mastery;
        await this.sidecarStore.saveThread(thread);
        this.emit("threads-changed", {
          sourcePath: thread.sourcePath,
          threadId: thread.threadId,
        });
      }
    }
  }

  async deleteKnowledgeCard(cardId: string): Promise<void> {
    if (!this.knowledgeStore) return;
    await this.knowledgeStore.deleteCard(cardId);
  }

  async toggleThreadStar(threadId: string): Promise<void> {
    const thread = this.sidecarStore.getThread(threadId);
    if (!thread) return;
    thread.starred = !thread.starred;
    await this.sidecarStore.saveThread(thread);
    this.emit("threads-changed", {
      sourcePath: thread.sourcePath,
      threadId,
    });
  }

  async toggleMessageStar(threadId: string, messageId: string): Promise<void> {
    const thread = this.sidecarStore.getThread(threadId);
    if (!thread) return;
    const msg = thread.messages.find((m) => m.id === messageId);
    if (!msg) return;
    msg.starred = !msg.starred;
    if (msg.starred) thread.starred = true;
    await this.sidecarStore.saveThread(thread);
    this.emit("threads-changed", {
      sourcePath: thread.sourcePath,
      threadId,
    });
  }

  async setMemoryMode(threadId: string, mode: MemoryMode): Promise<void> {
    const thread = this.sidecarStore.getThread(threadId);
    if (!thread) return;
    thread.memoryMode = mode;
    await this.sidecarStore.saveThread(thread);
    this.emit("threads-changed", {
      sourcePath: thread.sourcePath,
      threadId,
    });
  }

  async setModelOverride(
    threadId: string,
    modelKey: string | undefined
  ): Promise<void> {
    const thread = this.sidecarStore.getThread(threadId);
    if (!thread) return;
    thread.modelOverride = modelKey || undefined;
    await this.sidecarStore.saveThread(thread);
    this.emit("threads-changed", {
      sourcePath: thread.sourcePath,
      threadId,
    });
  }

  async compactThread(threadId: string): Promise<void> {
    const thread = this.sidecarStore.getThread(threadId);
    if (!thread) return;
    if (this.inFlightLocks.has(threadId)) {
      new Notice("当前对话正在生成中，请稍后再压缩。");
      return;
    }
    this.inFlightLocks.add(threadId);
    try {
      const summary = await this.orchestrator.compactThread(thread);
      thread.rollingSummary = summary;
      await this.sidecarStore.saveThread(thread);
      new Notice("已压缩较早轮次为段内滚动摘要（完整记录仍保留在侧车文件中）。");
      this.emit("threads-changed", {
        sourcePath: thread.sourcePath,
        threadId,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      new Notice(`压缩前文失败: ${msg}`, 6000);
    } finally {
      this.inFlightLocks.delete(threadId);
    }
  }

  async deleteThread(threadId: string): Promise<void> {
    const thread = this.sidecarStore.getThread(threadId);
    if (!thread) return;
    this.stopStreaming(threadId);
    this.distillService?.cancelThread?.(threadId);
    this.lastErrorByThread.delete(threadId);
    this.expandedThreads.delete(threadId);
    this.pendingQuotesByThread.delete(threadId);
    if (this.pinnedThreadId === threadId) {
      this.pinnedThreadId = null;
    }
    const branchKey = `${thread.sourcePath}::${thread.blockId}`;
    if (this.activeBranchByBlock.get(branchKey) === threadId) {
      this.activeBranchByBlock.delete(branchKey);
    }
    const sourcePath = thread.sourcePath;
    await this.sidecarStore.deleteThread(threadId);
    this.emit("threads-changed", { sourcePath, threadId });
  }

  async distillMessageToNote(
    thread: ThreadDocument,
    content: string,
    style: "sub-bullet" | "callout"
  ): Promise<void> {
    const file = this.app.vault.getAbstractFileByPath(thread.sourcePath);
    if (!(file instanceof TFile)) {
      new Notice(`找不到源笔记: ${thread.sourcePath}`);
      return;
    }
    const raw = await this.app.vault.cachedRead(file);
    const res = resolveThreadsForDocument(raw, [thread], thread.sourcePath);
    const matched = res.attached.find((a) =>
      a.threads.some((t) => t.threadId === thread.threadId)
    );
    if (!matched) {
      new Notice("无法定位原段落，请先重绑孤儿对话。");
      return;
    }
    await distillToNote(this.app, file, matched.block, content, style);
    new Notice("已将学习沉淀写入原段落下方。");
  }

  async appendToProjectMemory(
    sourcePath: string,
    entry: string
  ): Promise<string> {
    const settings = this.getSettings();
    const project = resolveProjectForPath(sourcePath, settings);
    return appendProjectMemoryEntry(this.app, project, settings, entry);
  }

  async rebindOrphanThread(
    threadId: string,
    file: TFile,
    targetBlock: ParsedBlock
  ): Promise<void> {
    const thread = this.sidecarStore.getThread(threadId);
    if (!thread) return;
    const anchored = await ensureBlockAnchor(this.app, file, targetBlock);
    thread.sourcePath = file.path;
    thread.blockId = anchored.blockId;
    thread.headingPath = anchored.block.headingPath;
    thread.blockExcerpt = anchored.block.cleanText.slice(0, 260);
    thread.blockHash = anchored.block.contentHash;
    thread.blockFingerprint = anchored.block.fingerprint;
    await this.sidecarStore.saveThread(thread);
    const linkedCard = this.knowledgeStore?.getCardByThreadId(threadId);
    if (linkedCard) {
      await this.knowledgeStore!.saveCard({
        ...linkedCard,
        sourcePath: file.path,
        blockId: anchored.blockId,
        headingPath: anchored.block.headingPath.slice(),
      });
    }
    this.expandedThreads.add(thread.threadId);
    this.emit("threads-changed", { sourcePath: file.path, threadId });
    new Notice("已成功将孤儿对话重新锚定到目标段落。");
  }

  async expandAllInFile(sourcePath: string): Promise<void> {
    const file = this.app.vault.getAbstractFileByPath(sourcePath);
    if (!(file instanceof TFile)) return;
    const raw = await this.app.vault.cachedRead(file);
    const threads = this.sidecarStore.getThreadsForSource(sourcePath);
    const { attached } = resolveThreadsForDocument(raw, threads, sourcePath);
    for (const anchor of attached) {
      const active =
        this.getActiveBranchForBlock(sourcePath, anchor.threads) ??
        anchor.threads[0];
      if (active) this.expandedThreads.add(active.threadId);
    }
    this.emit("ui-state-changed", { sourcePath });
  }

  collapseAllInFile(sourcePath: string): void {
    const threads = this.sidecarStore.getThreadsForSource(sourcePath);
    for (const t of threads) {
      this.expandedThreads.delete(t.threadId);
    }
    this.emit("ui-state-changed", { sourcePath });
  }

  async jumpToBlock(sourcePath: string, blockId: string, threadId?: string): Promise<void> {
    const file = this.app.vault.getAbstractFileByPath(sourcePath);
    if (!(file instanceof TFile)) {
      new Notice(`找不到笔记文件: ${sourcePath}`);
      return;
    }

    // Prefer an already open study leaf for this file; avoid hijacking the right sidebar
    let leaf: WorkspaceLeaf | null = null;
    this.app.workspace.iterateAllLeaves((l) => {
      if (leaf) return;
      if (l.view?.getViewType?.() === "blockmind-sidebar") return;
      const lf = (l.view as { file?: unknown })?.file;
      if (lf instanceof TFile && lf.path === file.path) {
        leaf = l;
      }
    });
    if (!leaf) {
      const activeLeaf = this.app.workspace.getLeaf(false);
      if (activeLeaf?.view?.getViewType?.() === "blockmind-sidebar") {
        leaf = this.app.workspace.getLeaf("tab");
      } else {
        leaf = activeLeaf;
      }
    }

    const content = await this.app.vault.cachedRead(file);
    const threads = this.sidecarStore.getThreadsForSource(sourcePath);
    const { blocks, attached } = resolveThreadsForDocument(
      content,
      threads,
      sourcePath
    );
    const targetAnchor = attached.find((a) =>
      a.threads.some((t) =>
        threadId ? t.threadId === threadId : t.blockId === blockId
      )
    );
    const targetBlock =
      targetAnchor?.block || blocks.find((b) => b.blockId === blockId);

    const line = targetBlock ? targetBlock.startLine : 0;
    if (isNotebookPath(sourcePath)) {
      await leaf.openFile(file);
    } else {
      await leaf.openFile(file, {
        eState: targetBlock ? { line } : undefined,
      });
    }
    this.app.workspace.setActiveLeaf(leaf, { focus: true });

    if (threadId) {
      this.activeBranchByBlock.set(`${sourcePath}::${blockId}`, threadId);
      this.expandedThreads.add(threadId);
      this.emit("ui-state-changed", { sourcePath, threadId });
    }

    if (isNotebookPath(sourcePath)) {
      const scrollToCell = (attempt = 0) => {
        const container = leaf?.view?.containerEl;
        if (!container) return;
        const cells = Array.from(
          container.querySelectorAll(".ipynb-cell")
        ) as HTMLElement[];
        if (cells.length === 0 && attempt < 18) {
          setTimeout(() => scrollToCell(attempt + 1), 80);
          return;
        }
        const targetEl =
          cells.find((c) => {
            const rawCid = c.dataset.cellId;
            return rawCid ? sanitizeCellAnchorId(rawCid) === blockId : false;
          }) || (targetBlock ? cells[targetBlock.startLine] : undefined);
        targetEl?.scrollIntoView({ behavior: "smooth", block: "center" });
      };
      setTimeout(() => scrollToCell(0), 60);
      return;
    }

    if (leaf.view instanceof MarkdownView && targetBlock) {
      const view = leaf.view;
      if (view.getMode?.() === "preview") {
        view.previewMode?.applyScroll?.(targetBlock.startLine);
      } else if (view.editor) {
        view.editor.setCursor({ line: targetBlock.startLine, ch: 0 });
        view.editor.scrollIntoView(
          {
            from: { line: targetBlock.startLine, ch: 0 },
            to: { line: targetBlock.anchorLine, ch: 0 },
          },
          true
        );
      }
    }
  }
}

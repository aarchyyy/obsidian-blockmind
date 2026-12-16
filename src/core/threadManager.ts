import { App, MarkdownView, Notice, TFile } from "obsidian";
import {
  distillToNote,
  ensureBlockAnchor,
  resolveThreadsForDocument,
} from "../anchor/blockAnchorEngine";
import { parseMarkdownBlocks } from "../anchor/blockParser";
import { ChatOrchestrator, MasteryCheckAction } from "../llm/orchestrator";
import {
  appendProjectMemoryEntry,
  resolveProjectForPath,
} from "../memory/projectResolver";
import {
  isNotebookPath,
  parseDocumentBlocks,
} from "../notebook/notebookParser";
import { SidecarStore } from "../storage/sidecarStore";
import type {
  ForkSource,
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
  | "ui-state-changed";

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
  private openSidebarHandler?: () => void;

  constructor(
    private app: App,
    private sidecarStore: SidecarStore,
    private orchestrator: ChatOrchestrator,
    private getSettings: () => PluginSettings
  ) {}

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
      this.openSidebarHandler?.();
    }
    this.emit("ui-state-changed", { threadId });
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
    const existingThreads = block.blockId
      ? this.sidecarStore.getThreadsForBlock(sourcePath, block.blockId)
      : [];

    if (existingThreads.length > 0 && !opts?.forkParent) {
      const active =
        this.getActiveBranchForBlock(sourcePath, existingThreads) ??
        existingThreads[0];
      this.expandedThreads.add(active.threadId);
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
      return this.sidecarStore.getThread(lockKey) ?? null;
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
          ? "🎯 请针对这段内容出题考考我，检验是否真正掌握。"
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
    this.emit("threads-changed", {
      sourcePath: thread.sourcePath,
      threadId,
    });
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
    this.lastErrorByThread.delete(threadId);
    this.expandedThreads.delete(threadId);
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

    const leaf = this.app.workspace.getLeaf(false);
    await leaf.openFile(file);

    const content = await this.app.vault.cachedRead(file);
    const threads = this.sidecarStore.getThreadsForSource(sourcePath);
    const { attached } = resolveThreadsForDocument(content, threads, sourcePath);
    const targetAnchor = attached.find((a) =>
      a.threads.some((t) =>
        threadId ? t.threadId === threadId : t.blockId === blockId
      )
    );

    if (threadId) {
      this.activeBranchByBlock.set(`${sourcePath}::${blockId}`, threadId);
      this.expandedThreads.add(threadId);
      this.emit("ui-state-changed", { sourcePath, threadId });
    }

    if (isNotebookPath(sourcePath) && targetAnchor) {
      const targetCellId = blockId.startsWith("cell-")
        ? blockId.slice(5)
        : blockId;
      const scrollToCell = () => {
        const container = leaf.view.containerEl;
        const cells = Array.from(
          container.querySelectorAll(".ipynb-cell")
        ) as HTMLElement[];
        const targetEl =
          cells.find((c) => c.dataset.cellId === targetCellId) ||
          cells[targetAnchor.block.startLine];
        targetEl?.scrollIntoView({ behavior: "smooth", block: "center" });
      };
      setTimeout(scrollToCell, 90);
      return;
    }

    const view = this.app.workspace.getActiveViewOfType(MarkdownView);
    if (view && targetAnchor && view.editor) {
      const line = targetAnchor.block.startLine;
      view.editor.setCursor({ line, ch: 0 });
      view.editor.scrollIntoView(
        { from: { line, ch: 0 }, to: { line: targetAnchor.block.anchorLine, ch: 0 } },
        true
      );
    }
  }
}

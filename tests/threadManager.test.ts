import { describe, expect, it, vi } from "vitest";
import { parseMarkdownBlocks } from "../src/anchor/blockParser";
import { ThreadManager } from "../src/core/threadManager";
import { ChatOrchestrator } from "../src/llm/orchestrator";
import { ContextAssembler } from "../src/memory/contextAssembler";
import { SummaryCacheStore } from "../src/memory/summaryCache";
import { SummaryService } from "../src/memory/summaryService";
import { BM25Index } from "../src/retrieval/bm25Index";
import { SidecarStore } from "../src/storage/sidecarStore";
import { DEFAULT_SETTINGS, PluginSettings } from "../src/types/models";
import { MockApp } from "./mocks/obsidian";

function makeTestSettings(apiKey = "sk-test-key"): PluginSettings {
  return {
    ...DEFAULT_SETTINGS,
    summaryPolicy: "manual",
    providers: DEFAULT_SETTINGS.providers.map((p) =>
      p.id === "deepseek" ? { ...p, apiKey } : { ...p }
    ),
  };
}

describe("ThreadManager (Lazy `+` Anchoring, Fork, Pre-flight Validation, Lock & Retry)", () => {
  function setupHarness(apiKey = "sk-test-key") {
    const app = new MockApp();
    const notePath = "notes/chapter-1.md";
    const initialContent = [
      "## 2. 双轨系统",
      "- 第一，KV 共享池实现。",
      "- 第二，XOR-Swizzle 消除 Bank 冲突。",
    ].join("\n");
    app.vault.seedFile(notePath, initialContent);

    const settings = makeTestSettings(apiKey);
    const sidecarStore = new SidecarStore(app as never, () => settings);
    const bm25 = new BM25Index();
    bm25.indexDocument(notePath, "vault", initialContent);
    const cache = new SummaryCacheStore(app as never, ".obsidian/plugins/bm");
    const summaryService = new SummaryService(
      app as never,
      cache,
      () => settings,
      async () => ""
    );
    const assembler = new ContextAssembler(
      app as never,
      bm25,
      summaryService,
      () => settings
    );
    const orchestrator = new ChatOrchestrator(
      app as never,
      assembler,
      bm25,
      cache,
      () => settings
    );

    const runTurnSpy = vi
      .spyOn(orchestrator, "runTurn")
      .mockImplementation(async (input) => ({
        content: `AI 回复 (${input.userQuestion})`,
        modelId: "deepseek::deepseek-chat",
        toolCalls: [],
        provenance: {
          effectiveMode: "auto",
          degradedToStage: false,
          stageKey: "vault::notes/chapter-1.md::2. 双轨系统::auto",
          stageHash: "hash1234",
          prefixTokenEstimate: 100,
          suffixTokenEstimate: 40,
          totalTokenEstimate: 140,
          memoryFileIncluded: false,
          retrievedSources: [],
          toolSources: [],
        },
        suggestedMastery:
          input.masteryAction === "evaluate" ? "mastered" : undefined,
        stageKey: "vault::notes/chapter-1.md::2. 双轨系统::auto",
        stageHash: "hash1234",
      }));

    const manager = new ThreadManager(
      app as never,
      sidecarStore,
      orchestrator,
      () => settings
    );

    return {
      app,
      notePath,
      initialContent,
      sidecarStore,
      orchestrator,
      runTurnSpy,
      manager,
    };
  }

  it("keeps source file untouched when opening and closing ephemeral `+` composer", async () => {
    const { app, notePath, initialContent, sidecarStore, manager } =
      setupHarness();
    const blocks = parseMarkdownBlocks(initialContent);

    manager.openEphemeralComposer(notePath, blocks[1]);
    expect(manager.ephemeralComposer).not.toBeNull();
    expect(await app.vault.adapter.read(notePath)).toBe(initialContent);
    expect(sidecarStore.getAllThreads()).toHaveLength(0);

    manager.closeEphemeralComposer();
    expect(manager.ephemeralComposer).toBeNull();
    expect(await app.vault.adapter.read(notePath)).toBe(initialContent);
  });

  it("aborts cleanly BEFORE injecting ^ai-xxxxxx when API key is missing", async () => {
    const { app, notePath, initialContent, sidecarStore, manager } =
      setupHarness("");
    const blocks = parseMarkdownBlocks(initialContent);

    const res = await manager.sendMessage({
      sourcePath: notePath,
      block: blocks[1],
      userText: "没有配置 key 的提问",
    });

    expect(res).toBeNull();
    expect(await app.vault.read({ path: notePath } as never)).toBe(initialContent);
    expect(sidecarStore.getAllThreads()).toHaveLength(0);
  });

  it("lazily anchors on first send, supports intra-block Fork & cross-block Fork without polluting parent", async () => {
    const { app, notePath, initialContent, sidecarStore, manager } =
      setupHarness();
    const blocks = parseMarkdownBlocks(initialContent);

    const mainThread = (await manager.sendMessage({
      sourcePath: notePath,
      block: blocks[1],
      userText: "槽位池大小怎么计算的？",
    }))!;

    const updatedNote = await app.vault.adapter.read(notePath);
    expect(updatedNote).toContain(`- 第一，KV 共享池实现。 ^${mainThread.blockId}`);
    expect(updatedNote).not.toContain(`- 第二，XOR-Swizzle 消除 Bank 冲突。 ^`);
    expect(mainThread.messages).toHaveLength(2);

    const forkedBranch = await manager.forkFromMessage(
      mainThread.threadId,
      mainThread.messages[1].id,
      "深度推导分支"
    );
    expect(forkedBranch).not.toBeNull();
    expect(forkedBranch!.blockId).toBe(mainThread.blockId);
    expect(forkedBranch!.threadId).not.toBe(mainThread.threadId);
    expect(forkedBranch!.forkSource?.type).toBe("thread");

    await manager.sendMessage({
      sourcePath: notePath,
      block: blocks[1],
      existingThreadId: forkedBranch!.threadId,
      userText: "分支里的独立追问",
    });

    expect(sidecarStore.getThread(mainThread.threadId)!.messages).toHaveLength(2);
    expect(sidecarStore.getThread(forkedBranch!.threadId)!.messages).toHaveLength(4);

    const liveBlocks = parseMarkdownBlocks(await app.vault.adapter.read(notePath));
    const block2Thread = (await manager.sendMessage({
      sourcePath: notePath,
      block: liveBlocks[2],
      userText: "结合第一段结论，这里怎么接上？",
      forkParent: {
        threadId: mainThread.threadId,
        messageId: mainThread.messages[1].id,
        label: "第一段",
      },
    }))!;

    expect(block2Thread.blockId).not.toBe(mainThread.blockId);
    expect(block2Thread.forkSource?.parentThreadId).toBe(mainThread.threadId);
    expect(block2Thread.messages).toHaveLength(4);

    const evaluated = (await manager.sendMessage({
      sourcePath: notePath,
      block: liveBlocks[2],
      existingThreadId: block2Thread.threadId,
      userText: "我理解是通过 XOR 映射 Bank。",
      masteryAction: "evaluate",
    }))!;
    expect(evaluated.mastery).toBe("mastered");

    await manager.setMastery(block2Thread.threadId, "shaky");
    expect(sidecarStore.getThread(block2Thread.threadId)!.mastery).toBe("shaky");
  });

  it("prevents duplicate concurrent sends and supports 1-click retry on failed reply without duplicating user messages", async () => {
    const { notePath, initialContent, sidecarStore, runTurnSpy, manager } =
      setupHarness();
    const blocks = parseMarkdownBlocks(initialContent);

    runTurnSpy.mockRejectedValueOnce(new Error("429 Rate Limit"));

    const failedThread = (await manager.sendMessage({
      sourcePath: notePath,
      block: blocks[1],
      userText: "首次提问遇限流",
    }))!;

    expect(failedThread.messages).toHaveLength(1);
    expect(manager.lastErrorByThread.get(failedThread.threadId)).toContain(
      "429 Rate Limit"
    );

    // Retry cleanly without creating a duplicate user message
    const retried = (await manager.retryLastTurn(failedThread.threadId))!;
    expect(retried.messages).toHaveLength(2);
    expect(retried.messages[0].role).toBe("user");
    expect(retried.messages[1].role).toBe("assistant");
    expect(manager.lastErrorByThread.has(failedThread.threadId)).toBe(false);

    // Concurrency lock test: overlapping send on same thread is ignored while active
    let resolveDelayed!: () => void;
    let markStarted!: () => void;
    const startedPromise = new Promise<void>((r) => {
      markStarted = r;
    });
    runTurnSpy.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          markStarted();
          resolveDelayed = () =>
            resolve({
              content: "完成",
              modelId: "deepseek::deepseek-chat",
              toolCalls: [],
              provenance: {
                effectiveMode: "auto",
                degradedToStage: false,
                stageKey: "sk",
                stageHash: "sh",
                prefixTokenEstimate: 10,
                suffixTokenEstimate: 10,
                totalTokenEstimate: 20,
                memoryFileIncluded: false,
                retrievedSources: [],
                toolSources: [],
              },
              stageKey: "sk",
              stageHash: "sh",
            });
        })
    );

    const p1 = manager.sendMessage({
      sourcePath: notePath,
      block: blocks[1],
      existingThreadId: failedThread.threadId,
      userText: "第一次点击",
    });
    const p2 = manager.sendMessage({
      sourcePath: notePath,
      block: blocks[1],
      existingThreadId: failedThread.threadId,
      userText: "误双击",
    });

    await p2; // Immediately returns locked thread without pushing duplicate
    await startedPromise;
    resolveDelayed();
    await p1;

    const finalMsgs = sidecarStore.getThread(failedThread.threadId)!.messages;
    expect(finalMsgs.filter((m) => m.content === "误双击")).toHaveLength(0);
    expect(finalMsgs).toHaveLength(4);
  });

  it("preserves exact masteryAction on retry even if answer contains '出题', records empty-abort error, cleans branch map on delete, and migrates SummaryCache", async () => {
    const { app, notePath, initialContent, sidecarStore, runTurnSpy, manager } =
      setupHarness();
    const blocks = parseMarkdownBlocks(initialContent);

    // 1. retryLastTurn keeps masteryAction="evaluate" even though user answer contains "出题"
    runTurnSpy.mockRejectedValueOnce(new Error("timeout"));
    const evalThread = (await manager.sendMessage({
      sourcePath: notePath,
      block: blocks[1],
      userText: "我理解你出的题目意思是共享槽位减少 6 倍。",
      masteryAction: "evaluate",
    }))!;
    expect(evalThread.messages[0].masteryAction).toBe("evaluate");

    const retried = (await manager.retryLastTurn(evalThread.threadId))!;
    const evalCall = runTurnSpy.mock.calls.at(-1)?.[0];
    expect(evalCall?.masteryAction).toBe("evaluate");
    expect(retried.messages[1].masteryAction).toBe("evaluate");

    // 2. Manual abort with zero streamed output surfaces lastErrorByThread (Retry/Discard banner)
    const abortErr = new Error("Aborted");
    abortErr.name = "AbortError";
    runTurnSpy.mockRejectedValueOnce(abortErr);

    await manager.sendMessage({
      sourcePath: notePath,
      block: blocks[1],
      existingThreadId: evalThread.threadId,
      userText: "中途取消的追问",
    });
    expect(manager.lastErrorByThread.get(evalThread.threadId)).toContain("停止生成");

    // 3. deleteThread cleans activeBranchByBlock
    const branchKey = `${notePath}::${evalThread.blockId}`;
    expect(manager.activeBranchByBlock.get(branchKey)).toBe(evalThread.threadId);
    await manager.deleteThread(evalThread.threadId);
    expect(manager.activeBranchByBlock.has(branchKey)).toBe(false);
    expect(sidecarStore.getThread(evalThread.threadId)).toBeUndefined();

    // 4. SummaryCacheStore.renameNote & flush cancelling pending debounce timer
    vi.useFakeTimers();
    try {
      const writeSpy = vi.spyOn(app.vault.adapter, "write");
      const cache = new SummaryCacheStore(app as never, ".obsidian/plugins/bm");
      cache.setNote("old/a.md", {
        hash: "h1",
        summary: "旧路径摘要",
        keyTerms: [],
        sections: [],
        updatedAt: "2026-12-17T00:00:00Z",
      });
      cache.renameNote("old/a.md", "new/a.md");
      expect(cache.getNote("old/a.md")).toBeUndefined();
      expect(cache.getNote("new/a.md")?.summary).toBe("旧路径摘要");

      await cache.flush();
      expect(writeSpy).toHaveBeenCalledTimes(1);

      // Pending timer was cleared by flush() — advancing timers must NOT double-write
      vi.advanceTimersByTime(2000);
      expect(writeSpy).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

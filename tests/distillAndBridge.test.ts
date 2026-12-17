import { describe, expect, it, vi } from "vitest";
import { parseMarkdownBlocks } from "../src/anchor/blockParser";
import { DistillService } from "../src/knowledge/distillService";
import { KnowledgeStore } from "../src/knowledge/knowledgeStore";
import { executeProjectTool } from "../src/llm/tools";
import { ContextAssembler } from "../src/memory/contextAssembler";
import { SummaryCacheStore } from "../src/memory/summaryCache";
import { SummaryService } from "../src/memory/summaryService";
import { BM25Index } from "../src/retrieval/bm25Index";
import { DEFAULT_SETTINGS, ThreadDocument } from "../src/types/models";
import { MockApp } from "./mocks/obsidian";

describe("DistillService, Prompt-Cache-Safe '以旧带新' Bridge & Knowledge Tools", () => {
  it("incrementally distills Q&As, filters hallucinated links, coalesces updates, and backfills threads", async () => {
    const app = new MockApp();
    const kStore = new KnowledgeStore(
      app as never,
      () => DEFAULT_SETTINGS,
      ".obsidian/plugins/bm"
    );

    const existingPriorThread: ThreadDocument = {
      schema: "blockmind-thread/v1",
      threadId: "th-prior1",
      blockId: "ai-prior1",
      sourcePath: "notes/kv.md",
      projectId: "vault",
      headingPath: ["KV Cache"],
      blockType: "paragraph",
      blockExcerpt: "GQA 按 2 个 KV 头存储槽位。",
      blockHash: "hp1",
      blockFingerprint: "fp1",
      memoryMode: "auto",
      mastery: "shaky",
      starred: false,
      createdAt: "2026-12-17T08:00:00Z",
      updatedAt: "2026-12-17T08:00:00Z",
      messages: [
        {
          id: "m1",
          role: "user",
          content: "GQA 为什么减少 KV 显存？",
          createdAt: "2026-12-17T08:00:00Z",
        },
        {
          id: "m2",
          role: "assistant",
          content:
            "因为 12 个 Q 头共享 2 个 KV 头，单槽 KV Cache 从 84 MiB 降到 14 MiB，直接缩小 6 倍。",
          createdAt: "2026-12-17T08:00:10Z",
        },
      ],
    };

    const newThread: ThreadDocument = {
      schema: "blockmind-thread/v1",
      threadId: "th-new2",
      blockId: "ai-new2",
      sourcePath: "notes/kv.md",
      projectId: "vault",
      headingPath: ["KV Cache"],
      blockType: "paragraph",
      blockExcerpt: "Batch=16 时共享权重批解码。",
      blockHash: "hn2",
      blockFingerprint: "fp2",
      memoryMode: "auto",
      mastery: "learning",
      starred: false,
      createdAt: "2026-12-17T08:10:00Z",
      updatedAt: "2026-12-17T08:10:00Z",
      messages: [
        {
          id: "m3",
          role: "user",
          content: "B=1..16 共享权重批解码如何与 16-Slot 槽位配合？",
          createdAt: "2026-12-17T08:10:00Z",
        },
        {
          id: "m4",
          role: "assistant",
          content:
            "16 个独立 Slot 对应最大 B=16 并发请求，共享同一次 3.0874 GB 权重读取，均摊访存带宽瓶颈。",
          createdAt: "2026-12-17T08:10:15Z",
        },
      ],
    };

    const llmSpy = vi.fn(async (_sys: string, userPrompt: string) => {
      if (userPrompt.includes("16-Slot 槽位配合")) {
        return [
          "```json",
          JSON.stringify({
            coreQuestion: "B=1..16 共享权重批解码如何配合 16-Slot？",
            conciseAnswer:
              "16 个独立 Slot 承载并发序列，权重一次读入供整批复用。",
            concepts: ["KV Cache", "Batch Decode"],
            misconceptions: [],
            links: [
              {
                targetCardId: "kc-prior1",
                relation: "extends",
                reason: "基于 14 MiB 单槽容量扩展至 16 槽位",
              },
              {
                targetCardId: "kc-nonexistent",
                relation: "prerequisite",
                reason: "should be stripped",
              },
            ],
          }),
          "```",
        ].join("\n");
      }
      return JSON.stringify({
        coreQuestion: "GQA 如何缩小 KV Cache 显存？",
        conciseAnswer: "12 个 Q 头共享 2 个 KV 头，单槽从 84 MiB 降至 14 MiB。",
        concepts: ["GQA", "KV Cache"],
        misconceptions: ["误认为 Q/K/V 头数必须 1:1"],
        links: [],
      });
    });

    const distill = new DistillService(
      app as never,
      kStore,
      () => DEFAULT_SETTINGS,
      llmSpy,
      () => true
    );

    const card1 = await distill.distillThreadNow(existingPriorThread);
    expect(card1?.cardId).toBe("kc-prior1");
    // Unchanged message count skips LLM on repeat call
    await distill.distillThreadNow(existingPriorThread);
    expect(llmSpy).toHaveBeenCalledTimes(1);

    const card2 = await distill.distillThreadNow(newThread);
    expect(card2?.cardId).toBe("kc-new2");
    expect(card2?.links).toHaveLength(1);
    expect(card2?.links[0].targetCardId).toBe("kc-prior1");

    // Batch backfill also supports extractive fallback when LLM is disabled
    const noLlmDistill = new DistillService(
      app as never,
      kStore,
      () => DEFAULT_SETTINGS,
      async () => "",
      () => false
    );
    const backfillTarget: ThreadDocument = {
      ...existingPriorThread,
      threadId: "th-backfill3",
      blockId: "ai-bf3",
    };
    const bfRes = await noLlmDistill.backfillProjectThreads(
      { id: "vault", name: "Vault", rootPrefix: "" },
      [existingPriorThread, newThread, backfillTarget]
    );
    expect(bfRes.createdOrUpdated).toBe(1);
    expect(kStore.getCardByThreadId("th-backfill3")).toBeDefined();
  });

  it("injects bridged cards ONLY into forkSuffix, keeps stablePrefix byte-identical, deduplicates across turns, and serves KB tools", async () => {
    const app = new MockApp();
    const notePath = "notes/chapter.md";
    const noteContent = [
      "# 2. KV 优化机制",
      "- 第一，GQA 采用 2 个 KV 头。",
      "- 第二，针对 16-Slot 共享权重批解码。",
    ].join("\n");
    app.vault.seedFile(notePath, noteContent);

    const bm25 = new BM25Index();
    bm25.indexDocument(notePath, "vault", noteContent);

    const cache = new SummaryCacheStore(app as never, ".obsidian/plugins/bm");
    const summaryService = new SummaryService(
      app as never,
      cache,
      () => ({ ...DEFAULT_SETTINGS, summaryPolicy: "manual" }),
      async () => ""
    );

    const kStore = new KnowledgeStore(
      app as never,
      () => DEFAULT_SETTINGS,
      ".obsidian/plugins/bm"
    );
    await kStore.saveCard({
      schema: "blockmind-card/v1",
      cardId: "kc-old-gqa",
      projectId: "vault",
      threadId: "th-old-gqa",
      sourcePath: notePath,
      blockId: "ai-b1",
      headingPath: ["2. KV 优化机制"],
      coreQuestion: "为什么 GQA 是 2 个 KV 头？",
      conciseAnswer: "Qwen2.5-1.5B 原生为 12 Q 头配 2 KV 头，避免冗余展开 6 倍。",
      concepts: ["GQA", "KV", "16-Slot"],
      misconceptions: ["容易漏算 14 MiB 单槽容量"],
      links: [],
      mastery: "shaky",
      origin: "obsidian",
      distilledMsgCount: 2,
      contentHash: "",
      createdAt: "2026-12-17T08:00:00Z",
      updatedAt: "2026-12-17T08:00:00Z",
    });

    const assembler = new ContextAssembler(
      app as never,
      bm25,
      summaryService,
      () => ({ ...DEFAULT_SETTINGS, summaryPolicy: "manual" }),
      kStore
    );

    const blocks = parseMarkdownBlocks(noteContent);
    const ctxBlock1 = await assembler.assemble({
      sourcePath: notePath,
      sourceContent: noteContent,
      allBlocks: blocks,
      targetBlock: blocks[1],
      userQuestion: "进一步总结这一段",
    });
    const ctxBlock2Turn1 = await assembler.assemble({
      sourcePath: notePath,
      sourceContent: noteContent,
      allBlocks: blocks,
      targetBlock: blocks[2],
      userQuestion: "16-Slot 怎么结合 GQA 降低访存？",
    });

    // Critical invariant: stablePrefix stays byte-for-byte identical across sibling blocks!
    expect(ctxBlock1.stageHash).toBe(ctxBlock2Turn1.stageHash);
    expect(ctxBlock1.stablePrefix.stageContextBlock).toBe(
      ctxBlock2Turn1.stablePrefix.stageContextBlock
    );
    expect(ctxBlock2Turn1.stablePrefix.stageContextBlock).not.toContain(
      "kc-old-gqa"
    );

    // Bridged knowledge appears inside forkSuffix & provenance
    expect(ctxBlock2Turn1.forkSuffix.anchorContextMessage).toContain(
      "kc-old-gqa"
    );
    expect(ctxBlock2Turn1.provenance.bridgedCards?.[0].cardId).toBe(
      "kc-old-gqa"
    );

    // Turn 2 on same thread MUST NOT re-inject kc-old-gqa (extreme token savings)
    const threadWithPrevBridge: ThreadDocument = {
      schema: "blockmind-thread/v1",
      threadId: "th-b2",
      blockId: "ai-b2",
      sourcePath: notePath,
      projectId: "vault",
      headingPath: ["2. KV 优化机制"],
      blockType: "list-item",
      blockExcerpt: blocks[2].cleanText,
      blockHash: blocks[2].contentHash,
      blockFingerprint: blocks[2].fingerprint,
      memoryMode: "auto",
      mastery: "learning",
      starred: false,
      createdAt: "2026-12-17T08:10:00Z",
      updatedAt: "2026-12-17T08:10:00Z",
      messages: [
        {
          id: "m1",
          role: "user",
          content: "Q1",
          createdAt: "2026-12-17T08:10:00Z",
        },
        {
          id: "m2",
          role: "assistant",
          content: "A1",
          createdAt: "2026-12-17T08:10:10Z",
          provenance: ctxBlock2Turn1.provenance,
        },
      ],
    };

    const ctxBlock2Turn2 = await assembler.assemble({
      sourcePath: notePath,
      sourceContent: noteContent,
      allBlocks: blocks,
      targetBlock: blocks[2],
      existingThread: threadWithPrevBridge,
      userQuestion: "继续问 16-Slot",
    });
    expect(ctxBlock2Turn2.provenance.bridgedCards).toBeUndefined();
    expect(ctxBlock2Turn2.forkSuffix.anchorContextMessage).not.toContain(
      "kc-old-gqa"
    );

    // Tools: recall_prior_qa & trace_concept_chain
    const recallRes = await executeProjectTool(
      "recall_prior_qa",
      { query: "GQA" },
      {
        app: app as never,
        bm25,
        summaryCache: cache,
        project: { id: "vault", name: "Vault", rootPrefix: "" },
        settings: DEFAULT_SETTINGS,
        knowledgeStore: kStore,
      }
    );
    expect(recallRes.rawResult).toContain("kc-old-gqa");

    const chainRes = await executeProjectTool(
      "trace_concept_chain",
      { query_or_card_id: "kc-old-gqa" },
      {
        app: app as never,
        bm25,
        summaryCache: cache,
        project: { id: "vault", name: "Vault", rootPrefix: "" },
        settings: DEFAULT_SETTINGS,
        knowledgeStore: kStore,
      }
    );
    expect(chainRes.rawResult).toContain("为什么 GQA 是 2 个 KV 头？");
  });
});

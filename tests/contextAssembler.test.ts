import { describe, expect, it } from "vitest";
import { parseMarkdownBlocks } from "../src/anchor/blockParser";
import {
  ContextAssembler,
  formatThreadHistoryWithPruning,
} from "../src/memory/contextAssembler";
import { SummaryCacheStore } from "../src/memory/summaryCache";
import { SummaryService } from "../src/memory/summaryService";
import { BM25Index } from "../src/retrieval/bm25Index";
import { DEFAULT_SETTINGS, ThreadDocument } from "../src/types/models";
import { MockApp } from "./mocks/obsidian";

describe("ContextAssembler (Stage-Base Prefix Forking & Anti-Contamination)", () => {
  it("produces byte-identical stablePrefix across sibling paragraphs in the same stage", async () => {
    const app = new MockApp();
    const notePath = "notes/chapter-1.md";
    const noteContent = [
      "# 2. 双轨系统与六项核心创新",
      "- 第一，2-Head 16-Slot 共享 KV 缓存。",
      "- 第二，零溢出 4-Chunk XOR-Swizzle 64B 合并 LDS。",
    ].join("\n");

    app.vault.seedFile(notePath, noteContent);
    app.vault.seedFile(
      "_ai_memory.md",
      "- GSU = Global Split-K Reduction\n- 用户偏好：跳过入门基础，直击硬件瓶颈"
    );
    app.vault.seedFile(
      "_ai_threads/vault/P1--th-1.md",
      "一段绝对不能泄漏到另一段上下文中的闲聊 SECRET_CHAT_P1"
    );

    const bm25 = new BM25Index();
    bm25.indexDocument(notePath, "vault", noteContent);

    const cache = new SummaryCacheStore(app as never, ".obsidian/plugins/bm");
    const summaryService = new SummaryService(
      app as never,
      cache,
      () => ({ ...DEFAULT_SETTINGS, summaryPolicy: "manual" }),
      async () => "摘要"
    );

    const assembler = new ContextAssembler(
      app as never,
      bm25,
      summaryService,
      () => ({ ...DEFAULT_SETTINGS, summaryPolicy: "manual" })
    );

    const blocks = parseMarkdownBlocks(noteContent);
    const block1 = blocks[1];
    const block2 = blocks[2];

    const threadOnBlock1: ThreadDocument = {
      schema: "blockmind-thread/v1",
      threadId: "th-p1",
      blockId: "ai-p1",
      sourcePath: notePath,
      projectId: "vault",
      headingPath: block1.headingPath,
      blockType: "list-item",
      blockExcerpt: block1.cleanText,
      blockHash: block1.contentHash,
      blockFingerprint: block1.fingerprint,
      memoryMode: "auto",
      mastery: "learning",
      starred: false,
      createdAt: "2026-12-09T10:00:00Z",
      updatedAt: "2026-12-09T10:00:00Z",
      messages: [
        {
          id: "m1",
          role: "user",
          content: "SECRET_CHAT_P1 问题",
          createdAt: "2026-12-09T10:00:00Z",
        },
        {
          id: "m2",
          role: "assistant",
          content: "SECRET_CHAT_P1 回答",
          createdAt: "2026-12-09T10:00:10Z",
        },
      ],
    };

    const ctx1 = await assembler.assemble({
      sourcePath: notePath,
      sourceContent: noteContent,
      allBlocks: blocks,
      targetBlock: block1,
      existingThread: threadOnBlock1,
      userQuestion: "继续追问第一段",
    });

    const ctx2 = await assembler.assemble({
      sourcePath: notePath,
      sourceContent: noteContent,
      allBlocks: blocks,
      targetBlock: block2,
      existingThread: undefined,
      userQuestion: "第二段的 bank 冲突怎么消除？",
    });

    // Core Prompt Caching & Stage Prefix Fork invariant:
    expect(ctx1.stageKey).toBe(ctx2.stageKey);
    expect(ctx1.stageHash).toBe(ctx2.stageHash);
    expect(ctx1.stablePrefix.systemPrompt).toBe(ctx2.stablePrefix.systemPrompt);
    expect(ctx1.stablePrefix.stageContextBlock).toBe(
      ctx2.stablePrefix.stageContextBlock
    );

    // _ai_memory.md lives inside stablePrefix:
    expect(ctx2.stablePrefix.stageContextBlock).toContain("GSU = Global Split-K");
    expect(ctx2.provenance.memoryFileIncluded).toBe(true);

    // Strict anti-contamination: Paragraph 2 NEVER sees Paragraph 1's chat or _ai_threads:
    const ctx2Serialized = JSON.stringify(ctx2);
    expect(ctx2Serialized).not.toContain("SECRET_CHAT_P1");
    expect(ctx2Serialized).not.toContain("_ai_threads");
    expect(ctx2.forkSuffix.historyMessages).toHaveLength(0);
  });

  it("auto-degrades long >25k-char documents to Stage Memory and injects stale diff notice", async () => {
    const app = new MockApp();
    const notePath = "notes/long-doc.md";
    const section1 = "# 第一阶段\n" + "这是早期阶段背景细节。".repeat(800);
    const section2 = "# 第二阶段\n" + "这是中期阶段细节。".repeat(800);
    const section3 =
      "# 第三阶段\n- 目标优化项：单步耗时从 500 us 降至 402.3 us。";
    const longDoc = [section1, section2, section3].join("\n\n");

    app.vault.seedFile(notePath, longDoc);
    const bm25 = new BM25Index();
    bm25.indexDocument(notePath, "vault", longDoc);

    const cache = new SummaryCacheStore(app as never, ".obsidian/plugins/bm");
    const summaryService = new SummaryService(
      app as never,
      cache,
      () => ({ ...DEFAULT_SETTINGS, summaryPolicy: "manual" }),
      async () => "摘要"
    );

    const assembler = new ContextAssembler(
      app as never,
      bm25,
      summaryService,
      () => ({
        ...DEFAULT_SETTINGS,
        summaryPolicy: "manual",
        stageDegradeThresholdTokens: 3000,
      })
    );

    const blocks = parseMarkdownBlocks(longDoc);
    const targetBlock = blocks[blocks.length - 1];

    const staleThread: ThreadDocument = {
      schema: "blockmind-thread/v1",
      threadId: "th-stale",
      blockId: "ai-stale1",
      sourcePath: notePath,
      projectId: "vault",
      headingPath: targetBlock.headingPath,
      blockType: "list-item",
      blockExcerpt: "- 目标优化项：单步耗时 500 us。",
      blockHash: "different_old_hash",
      blockFingerprint: "oldfp",
      memoryMode: "auto",
      mastery: "unassessed",
      starred: false,
      createdAt: "2026-12-09T10:00:00Z",
      updatedAt: "2026-12-09T10:00:00Z",
      messages: [],
    };

    const assembled = await assembler.assemble({
      sourcePath: notePath,
      sourceContent: longDoc,
      allBlocks: blocks,
      targetBlock,
      existingThread: staleThread,
      userQuestion: "现在为什么能降到 402.3 us？",
    });

    expect(assembled.provenance.degradedToStage).toBe(true);
    expect(assembled.stablePrefix.stageContextBlock).toContain(
      "Layer 2B: 本篇前序章节阶段记忆"
    );
    expect(assembled.stablePrefix.stageContextBlock).toContain("第一阶段");
    expect(assembled.stablePrefix.stageContextBlock).toContain("402.3 us");
    expect(assembled.forkSuffix.anchorContextMessage).toContain(
      "原段落已更新提示"
    );
    expect(assembled.forkSuffix.anchorContextMessage).toContain("500 us");
  });

  it("prunes raw tool payloads from older turns in isolated thread history", () => {
    const thread: ThreadDocument = {
      schema: "blockmind-thread/v1",
      threadId: "th-prune",
      blockId: "ai-p",
      sourcePath: "doc.md",
      projectId: "vault",
      headingPath: [],
      blockType: "paragraph",
      blockExcerpt: "excerpt",
      blockHash: "h",
      blockFingerprint: "fp",
      memoryMode: "auto",
      mastery: "learning",
      starred: false,
      createdAt: "2026-12-09T10:00:00Z",
      updatedAt: "2026-12-09T10:00:00Z",
      messages: [
        {
          id: "m1",
          role: "user",
          content: "Q1",
          createdAt: "2026-12-09T10:00:00Z",
        },
        {
          id: "m2",
          role: "assistant",
          content: "A1",
          createdAt: "2026-12-09T10:00:05Z",
          toolCalls: [
            {
              id: "tc1",
              name: "read_note_section",
              args: {},
              summary: "读取 审计.md § 3",
              rawResult: "HUGE_5000_CHAR_RAW_DUMP_SHOULD_BE_PRUNED",
            },
          ],
        },
        {
          id: "m3",
          role: "user",
          content: "Q2",
          createdAt: "2026-12-09T10:01:00Z",
        },
        {
          id: "m4",
          role: "assistant",
          content: "A2",
          createdAt: "2026-12-09T10:01:05Z",
        },
      ],
    };

    const formatted = formatThreadHistoryWithPruning(thread);
    expect(formatted[1].content).toContain("已查阅项目资料(已折叠): 读取 审计.md § 3");
    expect(formatted[1].content).not.toContain(
      "HUGE_5000_CHAR_RAW_DUMP_SHOULD_BE_PRUNED"
    );
  });

  it("truncates long per-block history within maxHistoryTokens while keeping rollingSummary and latest turns", () => {
    const messages = Array.from({ length: 20 }, (_, i) => ({
      id: `m-${i}`,
      role: (i % 2 === 0 ? "user" : "assistant") as "user" | "assistant",
      content: `轮次 ${i}：` + "细节内容".repeat(80),
      createdAt: "2026-12-09T10:00:00Z",
    }));

    const thread: ThreadDocument = {
      schema: "blockmind-thread/v1",
      threadId: "th-long",
      blockId: "ai-long",
      sourcePath: "doc.md",
      projectId: "vault",
      headingPath: [],
      blockType: "paragraph",
      blockExcerpt: "excerpt",
      blockHash: "h",
      blockFingerprint: "fp",
      memoryMode: "auto",
      mastery: "learning",
      starred: false,
      rollingSummary: {
        upToMessageId: "m-1",
        text: "早期结论摘要",
        updatedAt: "2026-12-09T10:00:00Z",
      },
      createdAt: "2026-12-09T10:00:00Z",
      updatedAt: "2026-12-09T10:00:00Z",
      messages,
    };

    const capped = formatThreadHistoryWithPruning(thread, 1500);
    expect(capped[0].content).toContain("早期结论摘要");
    expect(capped[capped.length - 1].content).toContain("轮次 19：");
    expect(capped.length).toBeLessThan(22);
  });
});

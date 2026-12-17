import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ensureBlockAnchor } from "../src/anchor/blockAnchorEngine";
import { parseMarkdownBlocks } from "../src/anchor/blockParser";
import {
  parseKnowledgeCardFromMarkdown,
  serializeKnowledgeCardToMarkdown,
} from "../src/knowledge/cardFormat";
import { DistillService } from "../src/knowledge/distillService";
import {
  KnowledgeHybridRetriever,
  traceConceptChain,
} from "../src/knowledge/hybridRetriever";
import { KnowledgeStore } from "../src/knowledge/knowledgeStore";
import { mergeLearningProfile } from "../src/knowledge/profileSchema";
import { ContextAssembler, formatThreadHistoryWithPruning } from "../src/memory/contextAssembler";
import {
  isExcludedProjectPath,
  isPathInProject,
  resolveProjectForPath,
} from "../src/memory/projectResolver";
import { SummaryCacheStore } from "../src/memory/summaryCache";
import { SummaryService } from "../src/memory/summaryService";
import { extractStdioMessagesFromBuffer } from "../src/mcp/server";
import { SqliteKnowledgeStore, buildSafeFtsQuery } from "../src/mcp/sqliteStore";
import { syncFromVault, writeCardToVault } from "../src/mcp/vaultSync";
import { parseNotebookBlocks } from "../src/notebook/notebookParser";
import { BM25Index, readNoteSectionFromContent } from "../src/retrieval/bm25Index";
import { DEFAULT_SETTINGS, KnowledgeCard, PluginSettings, ThreadDocument } from "../src/types/models";
import { sanitizeFileSegment } from "../src/utils/paths";
import { MockApp } from "./mocks/obsidian";

function makeSettings(overrides?: Partial<PluginSettings>): PluginSettings {
  return {
    ...DEFAULT_SETTINGS,
    providers: DEFAULT_SETTINGS.providers.map((p) => ({ ...p, models: [...p.models] })),
    quickPrompts: DEFAULT_SETTINGS.quickPrompts.map((p) => ({ ...p })),
    learningProfile: {
      ...DEFAULT_SETTINGS.learningProfile,
      embedding: { ...DEFAULT_SETTINGS.learningProfile.embedding! },
    },
    ...(overrides || {}),
  };
}

describe("Real-world study workflows & edge-case regressions", () => {
  it("parses single-line $$ math blocks and keeps table ^id anchors on separate lines", async () => {
    const md = [
      "$$E = mc^2$$",
      "",
      "| Model | Perplexity |",
      "| --- | --- |",
      "| MHA | 12.1 |",
      "| GQA | 12.3 |",
      "Next paragraph line",
    ].join("\n");

    const blocks = parseMarkdownBlocks(md);
    const mathBlock = blocks.find((b) => b.type === "math");
    expect(mathBlock).toBeDefined();
    expect(mathBlock?.cleanText).toContain("E = mc^2");

    const tableBlock = blocks.find((b) => b.type === "table");
    expect(tableBlock).toBeDefined();
    const app = new MockApp();
    const file = app.vault.seedFile("notes/table.md", md) as unknown as import("obsidian").TFile;
    await ensureBlockAnchor(
      app as unknown as import("obsidian").App,
      file,
      tableBlock!,
      "ai-tbl001"
    );
    const updated = await app.vault.read(file);
    expect(updated).toContain("| GQA | 12.3 |\n\n^ai-tbl001\n\nNext paragraph line");
  });

  it("refuses silent fallback to block 0 in ensureBlockAnchor when target block no longer exists", async () => {
    const app = new MockApp();
    const file = app.vault.seedFile("notes/a.md", "第一段内容") as unknown as import("obsidian").TFile;
    const blocksA = parseMarkdownBlocks("第一段内容\n\n已删除的段落");
    const missingBlock = blocksA[1];
    await expect(
      ensureBlockAnchor(
        app as unknown as import("obsidian").App,
        file,
        missingBlock,
        "ai-miss01"
      )
    ).rejects.toThrow("未能定位目标段落");
  });

  it("keeps .ipynb cell fingerprint, hash, and fallback ID invariant when outputs change", () => {
    const nb1 = JSON.stringify({
      cells: [
        {
          cell_type: "code",
          source: ["import torch\n", "print(torch.__version__)"],
          outputs: [{ output_type: "stream", name: "stdout", text: ["2.1.0\n"] }],
          metadata: {},
        },
      ],
    });
    const nb2 = JSON.stringify({
      cells: [
        {
          cell_type: "code",
          source: ["import torch\n", "print(torch.__version__)"],
          outputs: [{ output_type: "stream", name: "stdout", text: ["2.5.1\n"] }],
          metadata: {},
        },
      ],
    });

    const b1 = parseNotebookBlocks(nb1);
    const b2 = parseNotebookBlocks(nb2);
    expect(b1).toHaveLength(1);
    expect(b2).toHaveLength(1);
    expect(b1[0].fingerprint).toBe(b2[0].fingerprint);
    expect(b1[0].contentHash).toBe(b2[0].contentHash);
    expect(b1[0].blockId).toBe(b2[0].blockId);
  });

  it("respects manual summary policy, ignores anchor ^id changes in hash, and never caches LLM failures", async () => {
    const app = new MockApp();
    const settings = makeSettings({ summaryPolicy: "manual" });
    const cache = new SummaryCacheStore(app as unknown as import("obsidian").App, ".obsidian/plugins/test");

    let llmCalls = 0;
    let shouldFail = true;
    const summarySvc = new SummaryService(
      app as unknown as import("obsidian").App,
      cache,
      () => settings,
      async () => {
        llmCalls++;
        if (shouldFail) throw new Error("timeout");
        return "精简摘要：KV Cache 与 GQA 总结。";
      },
      () => true
    );

    const file = app.vault.seedFile(
      "d2l/ch1.md",
      "# Attention\n\nDetailed note body explaining GQA and KV cache behavior in detail."
    ) as unknown as import("obsidian").TFile;
    await summarySvc.getNoteSummary(file, { llmMode: "auto" });
    expect(llmCalls).toBe(0);

    await summarySvc.getNoteSummary(file, { llmMode: "force" });
    expect(llmCalls).toBe(1);
    expect(cache.getNote(file.path)).toBeUndefined();

    shouldFail = false;
    await summarySvc.getNoteSummary(file, { llmMode: "force" });
    expect(llmCalls).toBe(2);
    expect(cache.getNote(file.path)?.summary).toContain("GQA");

    await app.vault.modify(
      file,
      "# Attention\n\nDetailed note body explaining GQA and KV cache behavior in detail. ^ai-new999"
    );
    await summarySvc.getNoteSummary(file, { llmMode: "force" });
    expect(llmCalls).toBe(2);
  });

  it("keeps full-doc stablePrefix byte-identical across sections and puts multi-turn retrievals in turnContextMessage", async () => {
    const app = new MockApp();
    const settings = makeSettings({
      stageDegradeThresholdTokens: 50000,
      learningProfile: {
        ...DEFAULT_SETTINGS.learningProfile,
        teachingStyle: "feynman",
        enableBridgeByDefault: false,
      },
    });
    const bm25 = new BM25Index();
    const cache = new SummaryCacheStore(app as unknown as import("obsidian").App, ".obsidian/plugins/test");
    const summarySvc = new SummaryService(app as unknown as import("obsidian").App, cache, () => settings, async () => "");
    const assembler = new ContextAssembler(app as unknown as import("obsidian").App, bm25, summarySvc, () => settings);

    const doc = "# Section 1\n\nParagraph in sec 1.\n\n# Section 2\n\nParagraph in sec 2.";
    app.vault.seedFile("notes/guide.md", doc);
    app.vault.seedFile("notes/peer.md", "# Peer\n\nKVCache allocation details with cudaMalloc.");
    bm25.indexDocument("notes/peer.md", "vault", "# Peer\n\nKVCache allocation details with cudaMalloc.");

    const blocks = parseMarkdownBlocks(doc);
    const ctxSec1 = await assembler.assemble({
      sourcePath: "notes/guide.md",
      sourceContent: doc,
      allBlocks: blocks,
      targetBlock: blocks[1],
      userQuestion: "Explain section 1",
    });
    const ctxSec2 = await assembler.assemble({
      sourcePath: "notes/guide.md",
      sourceContent: doc,
      allBlocks: blocks,
      targetBlock: blocks[3],
      userQuestion: "Explain section 2",
    });

    expect(ctxSec1.stageHash).toBe(ctxSec2.stageHash);
    expect(ctxSec1.stablePrefix.stageContextBlock).toBe(ctxSec2.stablePrefix.stageContextBlock);
    expect(ctxSec1.forkSuffix.anchorContextMessage).toContain("直觉类比");

    const thread: ThreadDocument = {
      schema: "blockmind-thread/v1",
      threadId: "th-turn2",
      projectId: "vault",
      sourcePath: "notes/guide.md",
      blockId: "ai-sec1",
      blockType: "paragraph",
      headingPath: ["Section 1"],
      blockExcerpt: "Paragraph in sec 1.",
      blockHash: blocks[1].contentHash,
      blockFingerprint: blocks[1].fingerprint,
      memoryMode: "auto",
      mastery: "learning",
      starred: false,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      messages: [
        { id: "m1", role: "user", content: "First question", createdAt: "2026-01-01T00:00:00.000Z" },
        { id: "m2", role: "assistant", content: "First answer", createdAt: "2026-01-01T00:00:01.000Z" },
      ],
    };

    const ctxTurn2 = await assembler.assemble({
      sourcePath: "notes/guide.md",
      sourceContent: doc,
      allBlocks: blocks,
      targetBlock: blocks[1],
      existingThread: thread,
      userQuestion: "What about KVCache cudaMalloc?",
      selectedQuote: "sec 1",
    });

    expect(ctxTurn2.forkSuffix.turnContextMessage).toContain("KVCache allocation details");
    expect(ctxTurn2.forkSuffix.anchorContextMessage).not.toContain("KVCache allocation details");
    expect(formatThreadHistoryWithPruning(thread, 15)[0]?.role).toBe("user");
  });

  it("handles nested customProjectFolders and excludes .ipynb_checkpoints at any depth", () => {
    const settings = makeSettings({
      projectScopeMode: "custom-folders",
      customProjectFolders: ["courses", "courses/d2l-zh"],
    });
    expect(isExcludedProjectPath("courses/d2l-zh/.ipynb_checkpoints/ch1.ipynb", settings)).toBe(true);
    const parentProj = resolveProjectForPath("courses/intro.md", settings);
    const childProj = resolveProjectForPath("courses/d2l-zh/ch1.ipynb", settings);
    expect(parentProj.id).toBe("courses");
    expect(childProj.id).toBe("courses/d2l-zh");
    expect(isPathInProject("courses/d2l-zh/ch1.ipynb", parentProj, settings)).toBe(false);
    expect(isPathInProject("courses/d2l-zh/ch1.ipynb", childProj, settings)).toBe(true);
  });

  it("parses multi-line YAML Obsidian Properties, preserves custom card sections, repairs LaTeX JSON, and sanitizes dot paths", async () => {
    expect(sanitizeFileSegment("..")).toBe("untitled");
    expect(sanitizeFileSegment("v1.")).toBe("v1");

    const parsedProfile = mergeLearningProfile(DEFAULT_SETTINGS.learningProfile, {
      recallTopK: "" as unknown as number,
    });
    expect(parsedProfile.recallTopK).toBe(DEFAULT_SETTINGS.learningProfile.recallTopK);

    const cardMd = [
      "---",
      'schema: "blockmind-card/v1"',
      'card_id: "kc-yaml-1"',
      'project_id: "vault"',
      'core_question: "Why use RMSNorm?"',
      'concise_answer: "Avoids mean subtraction and reduces overhead."',
      "concepts:",
      '  - "RMSNorm"',
      '  - "LayerNorm"',
      'misconceptions: ["Assuming identical scale shift"]',
      'links: [{"targetCardId":"kc-yaml-1","relation":"extends"},{"targetCardId":"kc-base","relation":"prerequisite"}]',
      'mastery: "learning"',
      'origin: "obsidian"',
      "distilled_msg_count: 2",
      "---",
      "",
      "# 核心问题",
      "Why use RMSNorm?",
      "",
      "## 精炼结论",
      "Avoids mean subtraction and reduces overhead.",
      "",
      "## 我的补充笔记",
      "Llama 3 uses eps=1e-5.",
      "",
      "来源: notes/norm.md#^ai-1",
    ].join("\n");

    const parsedCard = parseKnowledgeCardFromMarkdown(cardMd);
    expect(parsedCard).not.toBeNull();
    expect(parsedCard?.concepts).toEqual(["RMSNorm", "LayerNorm"]);
    expect(parsedCard?.links).toHaveLength(1);
    expect(parsedCard?.links[0].targetCardId).toBe("kc-base");
    expect(parsedCard?.customSections).toContain("Llama 3 uses eps=1e-5.");

    const reserialized = serializeKnowledgeCardToMarkdown(parsedCard!);
    expect(reserialized).toContain("## 我的补充笔记");

    const app = new MockApp();
    const settings = makeSettings();
    const kStore = new KnowledgeStore(app as unknown as import("obsidian").App, () => settings, ".obsidian/plugins/test");
    const distillSvc = new DistillService(
      app as unknown as import("obsidian").App,
      kStore,
      () => settings,
      async () =>
        `{"coreQuestion":"梯度计算公式是什么？","conciseAnswer":"损失梯度满足 $\\nabla_x L = \\frac{1}{n} X^T (y - \\hat{y})$ 推导。","concepts":["梯度下降"],"misconceptions":[],"links":[]}`.replace(/\\\\/g, "\\"),
      () => true
    );

    const thread: ThreadDocument = {
      schema: "blockmind-thread/v1",
      threadId: "th-latex",
      projectId: "vault",
      sourcePath: "notes/norm.md",
      blockId: "ai-1",
      blockType: "paragraph",
      headingPath: [],
      blockExcerpt: "Gradient formula",
      blockHash: "h1",
      blockFingerprint: "gradient formula",
      memoryMode: "auto",
      mastery: "learning",
      starred: false,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      messages: [
        { id: "1", role: "user", content: "公式推导?", createdAt: "2026-01-01T00:00:00.000Z" },
        { id: "2", role: "assistant", content: "梯度表达式通过矩阵求导得到，注意均值分母系数。", createdAt: "2026-01-01T00:00:01.000Z" },
      ],
    };

    const card = await distillSvc.distillThreadNow(thread, { allowExtractiveFallback: false });
    expect(card).not.toBeNull();
    expect(card?.conciseAnswer).toContain("frac");

    distillSvc.cancelThread("th-latex");
  });

  it("filters candidates before topK slicing, guards short ASCII concept boundaries, and reads heading aliases cleanly", () => {
    const retriever = new KnowledgeHybridRetriever();
    const base: Omit<KnowledgeCard, "cardId" | "coreQuestion" | "concepts" | "mastery"> = {
      schema: "blockmind-card/v1",
      projectId: "p1",
      headingPath: [],
      conciseAnswer: "Transformer attention mechanism details",
      misconceptions: [],
      links: [],
      origin: "obsidian",
      distilledMsgCount: 2,
      contentHash: "h",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };

    retriever.upsertCard({
      ...base,
      cardId: "kc-ai",
      coreQuestion: "What is AI alignment?",
      concepts: ["ai"],
      mastery: "shaky",
    });

    // "main" contains "ai" as substring but must NOT trigger short concept "ai" graph match
    const falseHits = retriever.search({
      projectId: "p1",
      query: "main container loop",
      topK: 3,
      minScore: 0.001,
      weakCardBoost: 1.0,
    });
    expect(falseHits).toHaveLength(0);

    // Pre-slice filter check: target mastery card ranked after excluded card
    retriever.upsertCard({
      ...base,
      cardId: "kc-m1",
      coreQuestion: "Attention kernel QKV",
      concepts: ["QKV"],
      mastery: "mastered",
    });
    retriever.upsertCard({
      ...base,
      cardId: "kc-s1",
      coreQuestion: "Attention kernel softmax scaling",
      concepts: ["QKV"],
      mastery: "shaky",
    });
    const shakyOnly = retriever.search({
      projectId: "p1",
      query: "Attention kernel",
      topK: 1,
      minScore: 0.001,
      weakCardBoost: 1.0,
      masteryFilter: "shaky",
    });
    expect(shakyOnly).toHaveLength(1);
    expect(shakyOnly[0].card.cardId).toBe("kc-s1");

    const section = readNoteSectionFromContent("# 1.2 RMSNorm ^ai-sec1\n\nBody text.", "# 1.2 RMSNorm (片段 2)");
    expect(section.text).toContain("Body text.");

    const baseCard: KnowledgeCard = {
      ...base,
      cardId: "kc-root",
      coreQuestion: "Root",
      concepts: ["A"],
      mastery: "learning",
    };
    const childCard: KnowledgeCard = {
      ...base,
      cardId: "kc-ext",
      coreQuestion: "Child Extends Root",
      concepts: ["B"],
      mastery: "learning",
      links: [{ targetCardId: "kc-root", relation: "extends" }],
    };
    const chain = traceConceptChain([baseCard, childCard], "p1", "kc-root", 2);
    expect(chain.extensions.map((e) => e.card.cardId)).toContain("kc-ext");
  });

  it("handles split Content-Length MCP frames, rename-safe vaultSync, and SQLite busy_timeout", () => {
    const state = { buffer: Buffer.alloc(0), useContentLength: false };
    const msg = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" });
    const framed = `Content-Type: application/json\r\nContent-Length: ${Buffer.byteLength(msg)}\r\n\r\n${msg}`;

    state.buffer = Buffer.concat([state.buffer, Buffer.from(framed.slice(0, 18), "utf8")]);
    expect(extractStdioMessagesFromBuffer(state)).toEqual([]);

    state.buffer = Buffer.concat([state.buffer, Buffer.from(framed.slice(18), "utf8")]);
    const extracted = extractStdioMessagesFromBuffer(state);
    expect(extracted).toEqual([msg]);
    expect(state.useContentLength).toBe(true);

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "blockmind-realworld-"));
    try {
      const db = new SqliteKnowledgeStore(path.join(tmpDir, "db.sqlite"));
      const card: KnowledgeCard = {
        schema: "blockmind-card/v1",
        cardId: "kc-rename-1",
        projectId: "vault",
        headingPath: [],
        coreQuestion: "torch.nn.Module vs Parameter",
        conciseAnswer: "Parameters register automatically in torch.nn.Module.",
        concepts: ["torch.nn.Module"],
        misconceptions: [],
        links: [],
        mastery: "learning",
        origin: "mcp",
        distilledMsgCount: 2,
        contentHash: "h1",
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      };
      const meta = writeCardToVault(tmpDir, "_ai_threads", card);
      syncFromVault(tmpDir, "_ai_threads", db);

      // Move card Markdown file to a new path and ensure sync keeps the card intact
      const newRel = "_ai_threads/_knowledge/vault/renamed-card.md";
      fs.renameSync(path.join(tmpDir, meta.filePath), path.join(tmpDir, newRel));
      const resSync = syncFromVault(tmpDir, "_ai_threads", db);
      expect(resSync.removed).toBe(0);
      expect(db.getCard("kc-rename-1")).not.toBeNull();
      expect(buildSafeFtsQuery("torch.nn.Module")).toContain('"torch.nn.module"');
      db.close();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

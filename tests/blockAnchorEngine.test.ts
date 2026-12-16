import { describe, expect, it } from "vitest";
import {
  ensureBlockAnchor,
  formatDistilledNoteBlock,
  resolveThreadsForDocument,
} from "../src/anchor/blockAnchorEngine";
import { parseMarkdownBlocks } from "../src/anchor/blockParser";
import type { ThreadDocument } from "../src/types/models";
import { MockApp } from "./mocks/obsidian";

function makeThread(overrides: Partial<ThreadDocument>): ThreadDocument {
  return {
    schema: "blockmind-thread/v1",
    threadId: "th-test0001",
    blockId: "ai-abc123",
    sourcePath: "notes/chapter-1.md",
    projectId: "vault",
    headingPath: ["2. 双轨系统"],
    blockType: "list-item",
    blockExcerpt: "第二，零溢出 4-Chunk XOR-Swizzle 64B 合并 LDS 解码 MLP 核，B=1 耗时 1600 us。",
    blockHash: "oldhash",
    blockFingerprint: "第二零溢出4chunkxorswizzle64b合并lds解码mlp核b1耗时1600us",
    memoryMode: "auto",
    mastery: "learning",
    starred: false,
    createdAt: "2026-12-09T10:00:00Z",
    updatedAt: "2026-12-09T10:00:00Z",
    messages: [],
    ...overrides,
  };
}

describe("BlockAnchorEngine", () => {
  it("keeps exact ^id binding even after prepending 50 lines above", () => {
    const filler = Array.from({ length: 50 }, (_, i) => `前置行 ${i}`).join("\n");
    const doc = [
      filler,
      "",
      "## 2. 双轨系统",
      "- 第一，KV 缓存优化。",
      "- 第二，零溢出 4-Chunk XOR-Swizzle 64B 合并 LDS 解码 MLP 核，B=1 耗时 1600 us。 ^ai-abc123",
    ].join("\n");

    const blocks = parseMarkdownBlocks(doc);
    const targetBlock = blocks.find((b) => b.blockId === "ai-abc123")!;
    const thread = makeThread({ blockHash: targetBlock.contentHash });

    const res = resolveThreadsForDocument(doc, [thread]);
    expect(res.attached).toHaveLength(1);
    expect(res.orphaned).toHaveLength(0);
    expect(res.attached[0].recoveredByFingerprint).toBe(false);
    expect(res.attached[0].isStale).toBe(false);
    expect(res.attached[0].block.startLine).toBeGreaterThan(50);
  });

  it("recovers thread via fingerprint when ^id was accidentally deleted and flags stale edits", () => {
    const originalDoc = [
      "## 2. 双轨系统",
      "- 第二，零溢出 4-Chunk XOR-Swizzle 64B 合并 LDS 解码 MLP 核，B=1 耗时 1600 us。 ^ai-abc123",
    ].join("\n");
    const origBlock = parseMarkdownBlocks(originalDoc).find(
      (b) => b.blockId === "ai-abc123"
    )!;

    // User deleted ^ai-abc123 and updated latency number from 1600 to 1498.4
    const editedDoc = [
      "## 2. 双轨系统",
      "- 第二，零溢出 4-Chunk XOR-Swizzle 64B 合并 LDS 解码 MLP 核，B=1 耗时 1498.4 us。",
    ].join("\n");

    const thread = makeThread({
      blockHash: origBlock.contentHash,
      blockFingerprint: origBlock.fingerprint,
      blockExcerpt: origBlock.cleanText,
    });

    const res = resolveThreadsForDocument(editedDoc, [thread]);
    expect(res.attached).toHaveLength(1);
    expect(res.orphaned).toHaveLength(0);
    expect(res.attached[0].recoveredByFingerprint).toBe(true);
    expect(res.attached[0].isStale).toBe(true);
  });

  it("preserves thread as orphaned when anchored paragraph is deleted", () => {
    const editedDoc = "## 2. 双轨系统\n- 仅剩其他无关段落。\n";
    const res = resolveThreadsForDocument(editedDoc, [makeThread({})]);
    expect(res.attached).toHaveLength(0);
    expect(res.orphaned).toHaveLength(1);
    expect(res.orphaned[0].threadId).toBe("th-test0001");
  });

  it("lazily injects ^ai-xxxxxx into MockVault only when requested and formats distill notes", async () => {
    const app = new MockApp();
    const file = app.vault.seedFile(
      "notes/kernel.md",
      "## 核心\n- 段落 A\n- 段落 B\n"
    );
    const content = await app.vault.read(file);
    const blocks = parseMarkdownBlocks(content);
    const blockB = blocks[2];

    const anchored = await ensureBlockAnchor(
      app as never,
      file as never,
      blockB,
      "ai-zz9988"
    );
    expect(anchored.blockId).toBe("ai-zz9988");

    const updated = await app.vault.read(file);
    expect(updated).toContain("- 段落 A\n");
    expect(updated).toContain("- 段落 B ^ai-zz9988");

    const bullet = formatDistilledNoteBlock(
      anchored.block,
      "核心原因是 BANK 冲突消除。",
      "sub-bullet"
    );
    expect(bullet).toBe("  - 💡 **AI 沉淀**：核心原因是 BANK 冲突消除。");

    const callout = formatDistilledNoteBlock(
      anchored.block,
      "第一行\n第二行",
      "callout"
    );
    expect(callout).toContain("> [!note]- 💡 AI 学习沉淀");
    expect(callout).toContain("> 第一行");
  });
});

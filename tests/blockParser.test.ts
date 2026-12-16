import { createHash } from "crypto";
import { describe, expect, it } from "vitest";
import {
  applyAnchorInsertionToContent,
  computeTrigramSimilarity,
  findBlockAtLine,
  parseMarkdownBlocks,
} from "../src/anchor/blockParser";
import { sha256HexSync } from "../src/utils/hash";

describe("sha256HexSync", () => {
  it("matches Node native crypto SHA-256 on UTF-8 + CJK inputs", () => {
    const samples = [
      "",
      "hello world",
      "第一，2-Head 16-Slot 共享 KV 缓存与 postgsu_add_rmsnorm_exact_1536_kernel",
      "A".repeat(250),
    ];
    for (const s of samples) {
      const expected = createHash("sha256").update(s, "utf8").digest("hex");
      expect(sha256HexSync(s)).toBe(expected);
    }
  });
});

describe("parseMarkdownBlocks", () => {
  it("splits dense bulleted list items into independent per-item blocks", () => {
    const md = [
      "---",
      "title: 架构学习笔记",
      "---",
      "",
      "## 2. 双轨系统与六项核心创新",
      "",
      "- 第一，2-Head 16-Slot 共享 KV 缓存与 B=1..16 共享权重批解码：较旧 12 头展开缩小 6 倍。 ^ai-ab12cd",
      "- 第二，零溢出 4-Chunk XOR-Swizzle 64B 合并 LDS `v_mmac` 解码 MLP 核。",
      "  - 子项：28 层 Gate+Up+SiLU 在 B=1 耗时 1498.4 us。",
      "- 第三，短 Prefill 全套 0-ULP 合并 LDS 注意力与 MLP 核。",
    ].join("\n");

    const blocks = parseMarkdownBlocks(md);
    const listBlocks = blocks.filter((b) => b.type === "list-item");

    expect(listBlocks).toHaveLength(4);
    expect(listBlocks[0].blockId).toBe("ai-ab12cd");
    expect(listBlocks[0].cleanText).toContain("第一，2-Head 16-Slot");
    expect(listBlocks[0].cleanText).not.toContain("^ai-ab12cd");
    expect(listBlocks[0].headingPath).toEqual(["2. 双轨系统与六项核心创新"]);

    expect(listBlocks[1].blockId).toBeUndefined();
    expect(listBlocks[1].cleanText).toContain("第二，零溢出");
    expect(listBlocks[2].cleanText).toContain("子项：28 层");
    expect(listBlocks[3].cleanText).toContain("第三，短 Prefill");
  });

  it("handles fenced code blocks, tables, callouts, and standalone ^ai-xxxxxx lines", () => {
    const md = [
      "# 核函数实现",
      "",
      "```cpp",
      "__global__ void postgsu_add_rmsnorm_exact_1536_kernel() {",
      "  return;",
      "}",
      "```",
      "^ai-code01",
      "",
      "> [!info] 提示",
      "> 这是一个 Callout 块",
      "",
      "| 列A | 列B |",
      "| --- | --- |",
      "| 1 | 2 |",
      "^ai-tbl002",
    ].join("\n");

    const blocks = parseMarkdownBlocks(md);
    const codeBlock = blocks.find((b) => b.type === "code");
    const callout = blocks.find((b) => b.type === "callout");
    const table = blocks.find((b) => b.type === "table");

    expect(codeBlock).toBeDefined();
    expect(codeBlock?.blockId).toBe("ai-code01");
    expect(codeBlock?.anchorLine).toBe((codeBlock?.endLine ?? 0) + 1);

    expect(callout).toBeDefined();
    expect(callout?.cleanText).toContain("Callout 块");

    expect(table).toBeDefined();
    expect(table?.blockId).toBe("ai-tbl002");
    expect(table?.anchorLine).toBe((table?.endLine ?? 0) + 1);
  });

  it("inserts ^ai-xxxxxx cleanly at inline end for list/paragraph and next line for code", () => {
    const md = [
      "- 待锚定列表项",
      "",
      "```python",
      "print(1)",
      "```",
    ].join("\n");

    const blocks = parseMarkdownBlocks(md);
    const afterList = applyAnchorInsertionToContent(md, blocks[0], "ai-112233");
    expect(afterList.split("\n")[0]).toBe("- 待锚定列表项 ^ai-112233");

    const afterCode = applyAnchorInsertionToContent(md, blocks[1], "ai-445566");
    const lines = afterCode.split("\n");
    expect(lines[4]).toBe("```");
    expect(lines[5]).toBe("^ai-445566");

    const reparsed = parseMarkdownBlocks(afterCode);
    expect(reparsed[1].blockId).toBe("ai-445566");
    expect(findBlockAtLine(reparsed, 3)?.blockId).toBe("ai-445566");
  });

  it("computes high trigram similarity for minor edits", () => {
    const shortA = "28层gate+up+silu在b=1耗时1600us";
    const shortB = "28层gate+up+silu在b=1耗时1498.4us";
    expect(computeTrigramSimilarity(shortA, shortB)).toBeGreaterThan(0.6);

    const longA =
      "第二零溢出4chunkxorswizzle64b合并lds解码mlp核28层gate+up+silu在b=1耗时1600us";
    const longB =
      "第二零溢出4chunkxorswizzle64b合并lds解码mlp核28层gate+up+silu在b=1耗时1498.4us";
    expect(computeTrigramSimilarity(longA, longB)).toBeGreaterThan(0.72);
  });

  it("parses multi-line display math blocks ($$ ... $$) and places ^ai-xxxxxx on the next line", () => {
    const md = [
      "前一段正文",
      "",
      "$$",
      "L = \\frac{1}{N} \\sum_{i=1}^{N} (y_i - \\hat{y}_i)^2",
      "$$",
      "",
      "后一段正文",
    ].join("\n");

    const blocks = parseMarkdownBlocks(md);
    expect(blocks).toHaveLength(3);
    expect(blocks[1].type).toBe("math");
    expect(blocks[1].cleanText).toContain("\\frac{1}{N}");

    const anchored = applyAnchorInsertionToContent(md, blocks[1], "ai-math01");
    const lines = anchored.split("\n");
    expect(lines[4]).toBe("$$");
    expect(lines[5]).toBe("^ai-math01");

    const reparsed = parseMarkdownBlocks(anchored);
    expect(reparsed[1].blockId).toBe("ai-math01");
    expect(reparsed[1].anchorLine).toBe(5);
  });

  it("attaches standalone ^ai-xxxxxx lines to paragraphs, callouts, and blank-line-separated code blocks, and splits list->math boundaries", () => {
    const md = [
      "普通段落第一行",
      "^ai-para01",
      "",
      "> [!note] 带代码的 Callout",
      "> ```python",
      "> x = 1",
      "> ```",
      "^ai-call02",
      "",
      "```ts",
      "const a = 1;",
      "```",
      "",
      "^ai-code03",
      "",
      "- 紧邻公式的列表项",
      "$$",
      "y = Wx + b",
      "$$",
    ].join("\n");

    const blocks = parseMarkdownBlocks(md);
    const para = blocks.find((b) => b.blockId === "ai-para01");
    const callout = blocks.find((b) => b.blockId === "ai-call02");
    const code = blocks.find((b) => b.blockId === "ai-code03");
    const listItem = blocks.find((b) => b.type === "list-item");
    const math = blocks.find((b) => b.type === "math");

    expect(para?.type).toBe("paragraph");
    expect(para?.anchorLine).toBe(1);

    expect(callout?.type).toBe("callout");
    expect(callout?.anchorLine).toBe(7);

    expect(code?.type).toBe("code");
    expect(code?.anchorLine).toBe(13);

    expect(listItem?.cleanText).toBe("- 紧邻公式的列表项");
    expect(math?.cleanText).toContain("y = Wx + b");

    // Inserting blockId onto a callout ending with a code fence places ^id on a new line instead of breaking the closing fence
    const calloutNoIdMd = ["> [!tip] 代码", "> ```python", "> print(1)", "> ```"].join("\n");
    const calloutBlock = parseMarkdownBlocks(calloutNoIdMd)[0];
    const anchoredCallout = applyAnchorInsertionToContent(calloutNoIdMd, calloutBlock, "ai-safe99");
    expect(anchoredCallout.split("\n")[3]).toBe("> ```");
    expect(anchoredCallout.split("\n")[4]).toBe("^ai-safe99");
  });
});

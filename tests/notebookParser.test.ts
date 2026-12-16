import { describe, expect, it } from "vitest";
import {
  ensureBlockAnchor,
  resolveThreadsForDocument,
} from "../src/anchor/blockAnchorEngine";
import { ContextAssembler } from "../src/memory/contextAssembler";
import { SummaryCacheStore } from "../src/memory/summaryCache";
import { SummaryService } from "../src/memory/summaryService";
import {
  extractNotebookTextOutputs,
  insertDistilledCellInNotebook,
  notebookToReadableMarkdown,
  parseNotebookBlocks,
  toReadableStudyContent,
} from "../src/notebook/notebookParser";
import { BM25Index } from "../src/retrieval/bm25Index";
import { DEFAULT_SETTINGS, ThreadDocument } from "../src/types/models";
import { extractSelectionTextWithin } from "../src/ui/threadCardComponent";
import { MockApp } from "./mocks/obsidian";

const SAMPLE_D2L_IPYNB = JSON.stringify(
  {
    cells: [
      {
        cell_type: "markdown",
        id: "96370606",
        metadata: {},
        source: [
          "# 图像增广\n",
          ":label:`sec_image_augmentation`\n",
          "\n",
          "图像增广在对训练图像进行一系列随机变化之后，扩大训练集规模。\n",
        ],
      },
      {
        cell_type: "code",
        id: "38492047",
        execution_count: 1,
        metadata: {},
        outputs: [
          {
            output_type: "display_data",
            data: {
              "image/png": "BASE64_IMAGE_PAYLOAD_MUST_NOT_LEAK_INTO_TOKENS",
              "text/plain": ["<Figure size 350x250 with 1 Axes>"],
            },
          },
          {
            output_type: "stream",
            name: "stdout",
            text: ["aug_shape = (32, 3, 224, 224)\n"],
          },
        ],
        source: [
          "import torch\n",
          "import torchvision\n",
          "augs = torchvision.transforms.RandomHorizontalFlip()\n",
        ],
      },
      {
        cell_type: "markdown",
        id: "778899aa",
        metadata: {},
        source: ["## 常用的图像增广方法\n", "翻转与裁剪是最基础的增广算子。"],
      },
      {
        cell_type: "code",
        id: "bbcc1122",
        execution_count: 2,
        metadata: {},
        outputs: [],
        source: ["apply(img, torchvision.transforms.RandomResizedCrop(200))"],
      },
    ],
    metadata: {},
    nbformat: 4,
    nbformat_minor: 5,
  },
  null,
  1
);

describe("NotebookParser & .ipynb First-Class Integration", () => {
  it("parses D2L nbformat cells, propagates headingPath, and strips base64 images", () => {
    const blocks = parseNotebookBlocks(SAMPLE_D2L_IPYNB);
    expect(blocks).toHaveLength(4);

    expect(blocks[0].blockId).toBe("cell-96370606");
    expect(blocks[0].headingPath).toEqual(["图像增广"]);

    expect(blocks[1].blockId).toBe("cell-38492047");
    expect(blocks[1].type).toBe("code");
    expect(blocks[1].headingPath).toEqual(["图像增广"]);
    expect(blocks[1].cleanText).toContain("RandomHorizontalFlip");
    expect(blocks[1].cleanText).toContain("aug_shape = (32, 3, 224, 224)");
    expect(blocks[1].cleanText).not.toContain("BASE64_IMAGE_PAYLOAD");

    expect(blocks[3].blockId).toBe("cell-bbcc1122");
    expect(blocks[3].headingPath).toEqual(["图像增广", "常用的图像增广方法"]);

    const readable = notebookToReadableMarkdown(SAMPLE_D2L_IPYNB);
    expect(readable).toContain("# 图像增广");
    expect(readable).toContain("```python");
    expect(readable).not.toContain("BASE64_IMAGE_PAYLOAD");
  });

  it("never modifies .ipynb JSON during ensureBlockAnchor and resolves cell threads cleanly", async () => {
    const app = new MockApp();
    const nbPath = "pytorch/chapter_computer-vision/image-augmentation.ipynb";
    const file = app.vault.seedFile(nbPath, SAMPLE_D2L_IPYNB);

    const blocks = parseNotebookBlocks(SAMPLE_D2L_IPYNB);
    const anchored = await ensureBlockAnchor(
      app as never,
      file as never,
      blocks[1]
    );
    expect(anchored.blockId).toBe("cell-38492047");
    // Original .ipynb JSON must remain completely untouched
    expect(await app.vault.read(file)).toBe(SAMPLE_D2L_IPYNB);

    const thread: ThreadDocument = {
      schema: "blockmind-thread/v1",
      threadId: "th-nb1",
      blockId: "cell-38492047",
      sourcePath: nbPath,
      projectId: "vault",
      headingPath: blocks[1].headingPath,
      blockType: "code",
      blockExcerpt: blocks[1].cleanText.slice(0, 120),
      blockHash: blocks[1].contentHash,
      blockFingerprint: blocks[1].fingerprint,
      memoryMode: "auto",
      mastery: "learning",
      starred: false,
      createdAt: "2026-12-17T01:00:00Z",
      updatedAt: "2026-12-17T01:00:00Z",
      messages: [],
    };

    const resolved = resolveThreadsForDocument(
      SAMPLE_D2L_IPYNB,
      [thread],
      nbPath
    );
    expect(resolved.attached).toHaveLength(1);
    expect(resolved.orphaned).toHaveLength(0);
    expect(resolved.attached[0].isStale).toBe(false);
  });

  it("produces byte-identical stablePrefix across sibling notebook cells and indexes .ipynb into BM25", async () => {
    const app = new MockApp();
    const nbPath = "pytorch/chapter_computer-vision/image-augmentation.ipynb";
    app.vault.seedFile(nbPath, SAMPLE_D2L_IPYNB);

    const bm25 = new BM25Index();
    bm25.indexDocument(
      nbPath,
      "vault",
      toReadableStudyContent(nbPath, SAMPLE_D2L_IPYNB)
    );

    const hits = bm25.search("RandomHorizontalFlip", { projectId: "vault" });
    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0].path).toBe(nbPath);

    const cache = new SummaryCacheStore(app as never, ".obsidian/plugins/bm");
    const summaryService = new SummaryService(
      app as never,
      cache,
      () => ({ ...DEFAULT_SETTINGS, summaryPolicy: "manual" }),
      async () => ""
    );
    const assembler = new ContextAssembler(
      app as never,
      bm25,
      summaryService,
      () => ({ ...DEFAULT_SETTINGS, summaryPolicy: "manual" })
    );

    const blocks = parseNotebookBlocks(SAMPLE_D2L_IPYNB);
    // blocks[0] and blocks[1] share headingPath ["图像增广"]
    const ctx0 = await assembler.assemble({
      sourcePath: nbPath,
      sourceContent: SAMPLE_D2L_IPYNB,
      allBlocks: blocks,
      targetBlock: blocks[0],
      userQuestion: "什么是图像增广？",
    });
    const ctx1 = await assembler.assemble({
      sourcePath: nbPath,
      sourceContent: SAMPLE_D2L_IPYNB,
      allBlocks: blocks,
      targetBlock: blocks[1],
      userQuestion: "RandomHorizontalFlip 默认概率是多少？",
    });

    expect(ctx0.stageHash).toBe(ctx1.stageHash);
    expect(ctx0.stablePrefix.stageContextBlock).toBe(
      ctx1.stablePrefix.stageContextBlock
    );
    // LLM context must contain readable Python/Markdown, never raw JSON wrapper
    expect(ctx1.stablePrefix.stageContextBlock).toContain("import torch");
    expect(ctx1.stablePrefix.stageContextBlock).not.toContain('"nbformat"');
  });

  it("inserts distilled Markdown cells cleanly into nbformat JSON", () => {
    const updated = insertDistilledCellInNotebook(
      SAMPLE_D2L_IPYNB,
      "cell-38492047",
      "> [!note]- 💡 AI 学习沉淀\n> 默认翻转概率 p=0.5"
    );
    const parsed = JSON.parse(updated) as { cells: Array<{ cell_type: string; source: string[] }> };
    expect(parsed.cells).toHaveLength(5);
    expect(parsed.cells[2].cell_type).toBe("markdown");
    expect(parsed.cells[2].source.join("")).toContain("默认翻转概率 p=0.5");
  });

  it("extractSelectionTextWithin scopes selection strictly inside rootEl", () => {
    const fakeTextarea = {
      tagName: "TEXTAREA",
      value: "背景直觉：Qwen2.5-1.5B 用的是 GQA",
      selectionStart: 5,
      selectionEnd: 16,
    };
    const fakeRoot = {
      contains: (node: unknown) => node === fakeTextarea,
      ownerDocument: {
        activeElement: fakeTextarea,
        defaultView: { getSelection: () => null },
      },
    } as unknown as HTMLElement;

    expect(extractSelectionTextWithin(fakeRoot)).toBe("Qwen2.5-1.5");

    const outsideRoot = {
      contains: () => false,
      ownerDocument: {
        activeElement: fakeTextarea,
        defaultView: { getSelection: () => null },
      },
    } as unknown as HTMLElement;
    expect(extractSelectionTextWithin(outsideRoot)).toBe("");

    // When DOM selection is actively outside rootEl, do NOT steal old textarea selection
    const externalDomNode = {};
    const externalSelRoot = {
      contains: (node: unknown) => node === fakeTextarea,
      ownerDocument: {
        activeElement: fakeTextarea,
        defaultView: {
          getSelection: () => ({
            isCollapsed: false,
            rangeCount: 1,
            anchorNode: externalDomNode,
            focusNode: externalDomNode,
            getRangeAt: () => ({ commonAncestorContainer: externalDomNode }),
            toString: () => "外部正文选区",
          }),
        },
      },
    } as unknown as HTMLElement;
    expect(extractSelectionTextWithin(externalSelRoot)).toBe("");
  });

  it("preserves exact nbformat cell index even when middle cells are empty", () => {
    const nbWithEmptyCell = JSON.stringify({
      cells: [
        { cell_type: "markdown", id: "c0", source: "# 标题" },
        { cell_type: "code", id: "c1-empty", source: "   \n" },
        { cell_type: "code", id: "c2", source: "x = 42" },
      ],
    });
    const blocks = parseNotebookBlocks(nbWithEmptyCell);
    expect(blocks).toHaveLength(2);
    expect(blocks[0].startLine).toBe(0);
    expect(blocks[1].startLine).toBe(2);
    expect(blocks[1].blockId).toBe("cell-c2");
  });

  it("ignores fenced `#` comments in Markdown cells for headingPath and filters <Figure size ...> noise", () => {
    const nb = JSON.stringify({
      cells: [
        {
          cell_type: "markdown",
          id: "md1",
          source: [
            "# 真实标题\n",
            "```python\n",
            "# 伪标题注释不应该进入 headingPath\n",
            "print(1)\n",
            "```\n",
          ],
        },
        {
          cell_type: "code",
          id: "c1",
          source: "plot()",
          outputs: [
            {
              output_type: "display_data",
              data: { "text/plain": "<Figure size 350x250 with 1 Axes>" },
            },
            {
              output_type: "execute_result",
              data: { "text/plain": "tensor([1., 2.])" },
            },
          ],
        },
      ],
    });

    const blocks = parseNotebookBlocks(nb);
    expect(blocks[1].headingPath).toEqual(["真实标题"]);
    expect(blocks[1].cleanText).toContain("tensor([1., 2.])");
    expect(blocks[1].cleanText).not.toContain("<Figure size");

    expect(
      extractNotebookTextOutputs([
        {
          output_type: "display_data",
          data: { "text/plain": "<Figure size 400x300 with 1 Axes>" },
        },
      ])
    ).toBe("");
  });
});

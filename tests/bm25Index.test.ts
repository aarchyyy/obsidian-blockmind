import { describe, expect, it } from "vitest";
import { executeProjectTool } from "../src/llm/tools";
import { isExcludedProjectPath } from "../src/memory/projectResolver";
import { SummaryCacheStore } from "../src/memory/summaryCache";
import { splitTopSections } from "../src/memory/summaryService";
import {
  BM25Index,
  readNoteSectionFromContent,
  splitMarkdownIntoSections,
} from "../src/retrieval/bm25Index";
import { tokenize } from "../src/retrieval/tokenizer";
import { DEFAULT_SETTINGS } from "../src/types/models";
import { MockApp } from "./mocks/obsidian";

describe("Tokenizer & BM25Index", () => {
  it("preserves exact technical identifiers, camelCase splits, and CJK bigrams", () => {
    const tokens = tokenize(
      "第四，postgsu_add_rmsnorm_exact_1536_kernel 与 Qwen2SdpaAttention 双轨系统"
    );
    expect(tokens).toContain("postgsu_add_rmsnorm_exact_1536_kernel");
    expect(tokens).toContain("rmsnorm");
    expect(tokens).toContain("1536");
    expect(tokens).toContain("qwen");
    expect(tokens).toContain("sdpa");
    expect(tokens).toContain("attention");
    expect(tokens).toContain("双轨");
    expect(tokens).toContain("系统");
  });

  it("ranks exact technical symbols and 1-hop wikilink neighbors highest", () => {
    const idx = new BM25Index();
    idx.indexDocument(
      "修复/P2_核函数.md",
      "vault",
      "## 融合核\n将 postgsu_add_rmsnorm_exact_1536_kernel 的 PostGSU 归约合入单核。"
    );
    idx.indexDocument(
      "notes/dual-track.md",
      "vault",
      "## 架构\n双轨系统分为长上下文 C 集与短上下文 A/B 集，使用 PREFILL_CHUNK_SIZE=1024。"
    );
    idx.indexDocument(
      "杂项/流水账.md",
      "vault",
      "## 其他\n今天简单看了一下代码结构。"
    );

    const hits = idx.search("postgsu_add_rmsnorm_exact_1536_kernel 归约", {
      projectId: "vault",
    });
    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0].path).toBe("修复/P2_核函数.md");

    const prefillHits = idx.search("PREFILL_CHUNK_SIZE", {
      projectId: "vault",
      linkedBoostPaths: new Set(["notes/dual-track.md"]),
    });
    expect(prefillHits[0].path).toBe("notes/dual-track.md");
  });

  it("reads targeted heading sections accurately", () => {
    const content = [
      "# 第一章",
      "背景介绍",
      "## 1.2 核心公式",
      "E = mc^2",
      "## 1.3 后续",
      "其他内容",
    ].join("\n");

    const sec = readNoteSectionFromContent(content, "1.2 核心公式", 2000);
    expect(sec.heading).toBe("1.2 核心公式");
    expect(sec.text).toContain("E = mc^2");
    expect(sec.text).not.toContain("其他内容");
  });

  it("strictly blocks _ai_threads/ from ProjectResolver and LLM project tools", async () => {
    const app = new MockApp();
    app.vault.seedFile("正式笔记/实验.md", "## 结论\n测试通过");
    app.vault.seedFile(
      "_ai_threads/vault/secret--th-1.md",
      "不应该被项目检索到的私有聊天记录 SECRET_CHAT_MARKER"
    );

    expect(
      isExcludedProjectPath("_ai_threads/vault/secret--th-1.md", DEFAULT_SETTINGS)
    ).toBe(true);

    const bm25 = new BM25Index();
    bm25.indexDocument("正式笔记/实验.md", "vault", "## 结论\n测试通过");

    const cache = new SummaryCacheStore(app as never, ".obsidian/plugins/test");
    const project = { id: "vault", name: "Vault", rootPrefix: "" };

    const denied = await executeProjectTool(
      "read_note_section",
      { path: "_ai_threads/vault/secret--th-1.md" },
      {
        app: app as never,
        bm25,
        summaryCache: cache,
        project,
        settings: DEFAULT_SETTINGS,
      }
    );
    expect(denied.rawResult).toContain("拒绝访问");
    expect(denied.rawResult).not.toContain("SECRET_CHAT_MARKER");

    const listRes = await executeProjectTool(
      "list_project_files",
      {},
      {
        app: app as never,
        bm25,
        summaryCache: cache,
        project,
        settings: DEFAULT_SETTINGS,
      }
    );
    expect(listRes.rawResult).toContain("正式笔记/实验.md");
    expect(listRes.rawResult).not.toContain("_ai_threads");
  });

  it("ignores Python `# comment` lines inside fenced code blocks across splitters and supports clean removeDocument", () => {
    const mdWithCodeComments = [
      "## 主章节：图像增广",
      "",
      "```python",
      "# 初始化模型权重",
      "def train_step():",
      "    # 计算梯度并更新参数",
      "    return 1",
      "```",
      "",
      "这里是同一章节下的后续正文。",
      "",
      "## 下一小节",
      "下一小节正文。",
    ].join("\n");

    const bm25Sections = splitMarkdownIntoSections(mdWithCodeComments);
    expect(bm25Sections).toHaveLength(2);
    expect(bm25Sections[0].heading).toBe("主章节：图像增广");
    expect(bm25Sections[0].text).toContain("# 初始化模型权重");
    expect(bm25Sections[0].text).toContain("这里是同一章节下的后续正文。");
    expect(bm25Sections[1].heading).toBe("下一小节");

    const topSections = splitTopSections(mdWithCodeComments);
    expect(topSections).toHaveLength(2);
    expect(topSections[0].heading).toBe("主章节：图像增广");
    expect(topSections[0].text).toContain("这里是同一章节下的后续正文。");

    const extracted = readNoteSectionFromContent(
      mdWithCodeComments,
      "主章节：图像增广",
      4000
    );
    expect(extracted.text).toContain("这里是同一章节下的后续正文。");
    expect(extracted.text).not.toContain("下一小节正文。");

    const idx = new BM25Index();
    idx.indexDocument("a.md", "vault", "## A\nZebraQuantumFlux");
    idx.indexDocument("b.md", "vault", "## B\nMangoOrbitPulse");
    expect(idx.chunkCount).toBe(2);

    idx.removeDocument("a.md");
    expect(idx.chunkCount).toBe(1);
    expect(idx.search("ZebraQuantumFlux", { projectId: "vault" })).toHaveLength(0);
    expect(idx.search("MangoOrbitPulse", { projectId: "vault" })).toHaveLength(1);
  });
});

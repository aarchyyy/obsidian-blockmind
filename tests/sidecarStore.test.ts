import { describe, expect, it } from "vitest";
import {
  SidecarStore,
  parseThreadFromMarkdown,
  serializeThreadToMarkdown,
} from "../src/storage/sidecarStore";
import { DEFAULT_SETTINGS, ThreadDocument } from "../src/types/models";
import { MockApp } from "./mocks/obsidian";

describe("SidecarStore & Markdown serialization", () => {
  it("losslessly round-trips complex threads with code blocks, reasoning, tool traces, and forks", () => {
    const original: ThreadDocument = {
      schema: "blockmind-thread/v1",
      threadId: "th-fork9911",
      blockId: "ai-x7y8z9",
      sourcePath: "notes/chapter-1.md",
      projectId: "gpu-study",
      headingPath: ["2. 双轨系统与六项核心创新", "第二项"],
      blockType: "list-item",
      blockExcerpt: '第二，"零溢出" 4-Chunk XOR-Swizzle: `col ^ (row & 7)`',
      blockHash: "deadbeef12345678",
      blockFingerprint: "第二零溢出4chunkxorswizzle",
      memoryMode: "stage",
      modelOverride: "deepseek::deepseek-reasoner",
      mastery: "shaky",
      starred: true,
      forkSource: {
        type: "thread",
        stageKey: "gpu-study::notes/chapter-1.md::2. 双轨系统::stage",
        stageHash: "cafe001122334455",
        parentThreadId: "th-parent01",
        parentMessageId: "m-2",
        branchLabel: "数学推导分支",
      },
      rollingSummary: {
        upToMessageId: "m-1",
        text: "前序讨论确认了 LDS stride 为 64B。",
        updatedAt: "2026-12-09T11:00:00Z",
      },
      createdAt: "2026-12-09T10:00:00Z",
      updatedAt: "2026-12-09T12:00:00Z",
      messages: [
        {
          id: "m-1",
          role: "user",
          content: "为什么 col ^ (row & 7) 能消除 Bank 冲突？",
          createdAt: "2026-12-09T10:01:00Z",
          quote: "col ^ (row & 7)",
          references: [
            {
              threadId: "th-other",
              sourcePath: "gpu-study/lds-basics.md",
              blockExcerpt: "AMD RDNA/CDNA 32 Bank 结构",
              snippet: "32 个 4B Bank...",
            },
          ],
        },
        {
          id: "m-2",
          role: "assistant",
          createdAt: "2026-12-09T10:01:20Z",
          modelId: "deepseek::deepseek-reasoner",
          starred: true,
          reasoning: "步骤 1: 映射 32 Banks...\n步骤 2: XOR 双射性质...",
          toolCalls: [
            {
              id: "tc-1",
              name: "read_note_section",
              args: { path: "gpu-study/lds-basics.md" },
              summary: "读取 gpu-study/lds-basics.md § Bank布局",
              rawResult: "详细内容...",
            },
          ],
          provenance: {
            effectiveMode: "stage",
            degradedToStage: true,
            stageKey: "sk",
            stageHash: "sh",
            prefixTokenEstimate: 4200,
            suffixTokenEstimate: 850,
            totalTokenEstimate: 5050,
            memoryFileIncluded: true,
            retrievedSources: [{ path: "gpu-study/lds-basics.md", score: 4.5 }],
            toolSources: ["gpu-study/lds-basics.md"],
            cacheReadTokens: 3800,
            promptTokens: 5000,
          },
          isMasteryCheck: true,
          suggestedMastery: "shaky",
          content: [
            "因为按位异或是双射函数：",
            "",
            "```markdown",
            "<!-- blockmind:msg literal inside code fence should not split -->",
            "```",
          ].join("\n"),
        },
      ],
    };

    const md = serializeThreadToMarkdown(original);
    expect(md).toContain('schema: "blockmind-thread/v1"');
    expect(md).toContain("> [!quote] 锚定原文");
    expect(md).toContain("### 🙋 提问");
    expect(md).toContain("### 🤖 回答");

    const parsed = parseThreadFromMarkdown(md);
    expect(parsed).not.toBeNull();
    expect(parsed!.threadId).toBe(original.threadId);
    expect(parsed!.blockId).toBe(original.blockId);
    expect(parsed!.blockExcerpt).toBe(original.blockExcerpt);
    expect(parsed!.mastery).toBe("shaky");
    expect(parsed!.starred).toBe(true);
    expect(parsed!.forkSource?.branchLabel).toBe("数学推导分支");
    expect(parsed!.rollingSummary?.text).toContain("LDS stride");
    expect(parsed!.messages).toHaveLength(2);
    expect(parsed!.messages[0].quote).toBe("col ^ (row & 7)");
    expect(parsed!.messages[0].references).toHaveLength(1);
    expect(parsed!.messages[1].reasoning).toContain("XOR 双射性质");
    expect(parsed!.messages[1].toolCalls?.[0].name).toBe("read_note_section");
    expect(parsed!.messages[1].provenance?.cacheReadTokens).toBe(3800);
    expect(parsed!.messages[1].suggestedMastery).toBe("shaky");
    expect(parsed!.messages[1].content).toContain(
      "<!-- blockmind:msg literal inside code fence should not split -->"
    );
  });

  it("indexes sidecars, supports filters, and updates sourcePath on note rename", async () => {
    const app = new MockApp();
    const store = new SidecarStore(app as never, () => DEFAULT_SETTINGS);

    const t1: ThreadDocument = {
      schema: "blockmind-thread/v1",
      threadId: "th-1",
      blockId: "ai-111111",
      sourcePath: "旧目录/笔记1.md",
      projectId: "p1",
      headingPath: [],
      blockType: "paragraph",
      blockExcerpt: "KV Cache 内存池",
      blockHash: "h1",
      blockFingerprint: "fp1",
      memoryMode: "auto",
      mastery: "learning",
      starred: true,
      createdAt: "2026-12-09T09:00:00Z",
      updatedAt: "2026-12-09T09:00:00Z",
      messages: [
        {
          id: "m1",
          role: "user",
          content: "如何压缩槽位？",
          createdAt: "2026-12-09T09:00:00Z",
        },
      ],
    };

    await store.saveThread(t1);

    const store2 = new SidecarStore(app as never, () => DEFAULT_SETTINGS);
    await store2.loadAll();

    expect(store2.getAllThreads()).toHaveLength(1);
    expect(
      store2.searchThreads("压缩槽位", { starredOnly: true, mastery: "learning" })
    ).toHaveLength(1);
    expect(
      store2.searchThreads("压缩槽位", { mastery: "mastered" })
    ).toHaveLength(0);

    await store2.handleSourceRename("旧目录/笔记1.md", "新目录/笔记1_改名.md");
    expect(store2.getThreadsForSource("旧目录/笔记1.md")).toHaveLength(0);
    expect(store2.getThreadsForSource("新目录/笔记1_改名.md")).toHaveLength(1);

    // Self-written sidecar file within suppression window should return false (no redundant reload)
    const sidecarPath = store2.getSidecarPath(t1);
    const sidecarFile = app.vault.getAbstractFileByPath(sidecarPath);
    expect(
      await store2.reloadSidecarFile(sidecarFile as never)
    ).toBe(false);
  });

  it("escapes `-->` in HTML comment JSON, recovers from unclosed fences, preserves masteryAction, and migrates projectId on rename", async () => {
    const app = new MockApp();
    const store = new SidecarStore(app as never, () => DEFAULT_SETTINGS);

    const thread: ThreadDocument = {
      schema: "blockmind-thread/v1",
      threadId: "th-resilient",
      blockId: "ai-r12345",
      sourcePath: "projA/note.md",
      projectId: "projA",
      headingPath: ["章节"],
      blockType: "paragraph",
      blockExcerpt: "指针推导",
      blockHash: "h-r",
      blockFingerprint: "fp-r",
      memoryMode: "auto",
      mastery: "learning",
      starred: false,
      createdAt: "2026-12-17T00:00:00Z",
      updatedAt: "2026-12-17T00:00:00Z",
      messages: [
        {
          id: "m1",
          role: "user",
          content: "帮我评估这段回答，出题部分也一起说下",
          createdAt: "2026-12-17T00:01:00Z",
          quote: "a --> b 箭头不应截断注释",
          isMasteryCheck: true,
          masteryAction: "evaluate",
        },
        {
          id: "m2",
          role: "assistant",
          content: [
            "半截未闭合的代码块：",
            "```python",
            "def broken():",
            "    return 1",
            // Intentionally unclosed code fence (simulates aborted stream)
          ].join("\n"),
          createdAt: "2026-12-17T00:02:00Z",
          toolCalls: [
            {
              id: "tc-arrow",
              name: "search_project_notes",
              args: { query: "-->" },
              summary: "包含 --> 字符的工具输出",
              rawResult: "注释安全测试 --> 结束符不得破坏 HTML 注释",
            },
          ],
        },
        {
          id: "m3",
          role: "user",
          content: "第三条后续追问不能被前面未闭合代码块吞掉",
          createdAt: "2026-12-17T00:03:00Z",
        },
      ],
    };

    const serialized = serializeThreadToMarkdown(thread);
    expect(serialized).toContain("--\\u003e");
    const commentLines = serialized
      .split("\n")
      .filter((l) => l.startsWith("<!-- blockmind:"));
    for (const cLine of commentLines) {
      expect(cLine.match(/-->/g)).toHaveLength(1);
    }

    const reparsed = parseThreadFromMarkdown(serialized);
    expect(reparsed).not.toBeNull();
    expect(reparsed!.messages).toHaveLength(3);
    expect(reparsed!.messages[0].quote).toBe("a --> b 箭头不应截断注释");
    expect(reparsed!.messages[0].masteryAction).toBe("evaluate");
    expect(reparsed!.messages[1].toolCalls?.[0].rawResult).toBe(
      "注释安全测试 --> 结束符不得破坏 HTML 注释"
    );
    expect(reparsed!.messages[2].content).toBe(
      "第三条后续追问不能被前面未闭合代码块吞掉"
    );

    await store.saveThread(thread);
    await store.handleSourceRename("projA/note.md", "projB/note.md", "projB");
    const renamed = store.getThread("th-resilient");
    expect(renamed?.sourcePath).toBe("projB/note.md");
    expect(renamed?.projectId).toBe("projB");
  });
});

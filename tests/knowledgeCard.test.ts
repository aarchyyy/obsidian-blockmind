import { describe, expect, it } from "vitest";
import {
  parseKnowledgeCardFromMarkdown,
  serializeKnowledgeCardToMarkdown,
} from "../src/knowledge/cardFormat";
import {
  mergeLearningProfile,
  readProjectLearningProfile,
} from "../src/knowledge/profileResolver";
import { SidecarStore } from "../src/storage/sidecarStore";
import {
  DEFAULT_LEARNING_PROFILE,
  DEFAULT_SETTINGS,
  KnowledgeCard,
} from "../src/types/models";
import { MockApp } from "./mocks/obsidian";

describe("KnowledgeCard Markdown Format, Sidecar Exclusion & Project Profile", () => {
  it("losslessly round-trips KnowledgeCard Markdown and honors direct body edits", () => {
    const original: KnowledgeCard = {
      schema: "blockmind-card/v1",
      cardId: "kc-gqa001",
      projectId: "gpu-study",
      threadId: "th-gqa001",
      sourcePath: "notes/chapter-1.md",
      blockId: "ai-f5pd0w",
      headingPath: ["2. 双轨系统", "第一项"],
      coreQuestion: "为什么 2-Head 16-Slot KV 缓存能比旧 12 头展开显存缩小 6 倍？",
      conciseAnswer:
        "Qwen2.5-1.5B 采用 GQA（12 个 Q 头共享 2 个 KV 头），按原始 2 个 KV 头组织槽位 `[28, 16, 2, 512, 128]`，单槽从 84 MiB 降至 14 MiB。",
      concepts: ["GQA", "KV Cache", "q_h / 6"],
      misconceptions: ["误以为 12 个 Q 头各自独立存储一份 K/V"],
      links: [
        {
          targetCardId: "kc-xor002",
          relation: "extends",
          reason: "同属解码访存优化",
        },
      ],
      mastery: "shaky",
      origin: "obsidian",
      distilledMsgCount: 4,
      contentHash: "",
      createdAt: "2026-12-17T08:00:00Z",
      updatedAt: "2026-12-17T08:05:00Z",
    };

    const md = serializeKnowledgeCardToMarkdown(original);
    expect(md).toContain('schema: "blockmind-card/v1"');
    expect(md).toContain("# 核心问题");
    expect(md).toContain("## 精炼结论");

    const parsed = parseKnowledgeCardFromMarkdown(md);
    expect(parsed).not.toBeNull();
    expect(parsed!.cardId).toBe("kc-gqa001");
    expect(parsed!.concepts).toEqual(["GQA", "KV Cache", "q_h / 6"]);
    expect(parsed!.misconceptions).toEqual(["误以为 12 个 Q 头各自独立存储一份 K/V"]);
    expect(parsed!.links).toHaveLength(1);
    expect(parsed!.links[0].relation).toBe("extends");
    expect(parsed!.mastery).toBe("shaky");

    // Direct user edit inside Markdown body overrides stale frontmatter summary
    const bodyMarker = "## 精炼结论\n";
    const splitIdx = md.indexOf(bodyMarker);
    const editedBody =
      md.slice(0, splitIdx) +
      md
        .slice(splitIdx)
        .replace(
          "Qwen2.5-1.5B 采用 GQA（12 个 Q 头共享 2 个 KV 头），按原始 2 个 KV 头组织槽位 `[28, 16, 2, 512, 128]`，单槽从 84 MiB 降至 14 MiB。",
          "人工修正：核心在于 GQA 的 12:2 头复用比，单槽显存严格缩小为原来的 1/6。"
        );
    const reparsed = parseKnowledgeCardFromMarkdown(editedBody);
    expect(reparsed!.conciseAnswer).toBe(
      "人工修正：核心在于 GQA 的 12:2 头复用比，单槽显存严格缩小为原来的 1/6。"
    );
    expect(reparsed!.contentHash).not.toBe(parsed!.contentHash);
  });

  it("ensures SidecarStore skips `_ai_threads/_knowledge/` cards", async () => {
    const app = new MockApp();
    const card: KnowledgeCard = {
      schema: "blockmind-card/v1",
      cardId: "kc-ignore1",
      projectId: "vault",
      threadId: "th-x",
      headingPath: [],
      coreQuestion: "Q",
      conciseAnswer: "A",
      concepts: ["BM25"],
      misconceptions: [],
      links: [],
      mastery: "learning",
      origin: "obsidian",
      distilledMsgCount: 2,
      contentHash: "h",
      createdAt: "2026-12-17T08:00:00Z",
      updatedAt: "2026-12-17T08:00:00Z",
    };

    const cardFile = app.vault.seedFile(
      "_ai_threads/_knowledge/vault/kc-ignore1.md",
      serializeKnowledgeCardToMarkdown(card)
    );

    const store = new SidecarStore(app as never, () => DEFAULT_SETTINGS);
    await store.loadAll();
    expect(store.getAllThreads()).toHaveLength(0);
    expect(await store.reloadSidecarFile(cardFile as never)).toBe(false);
  });

  it("merges `.blockmind.json` project profiles with numeric clamping and malformed JSON fallback", async () => {
    const app = new MockApp();
    app.vault.seedFile(
      "d2l-zh/.blockmind.json",
      JSON.stringify({
        teachingStyle: "defense-drill",
        recallTopK: 99,
        weakCardBoost: 9.0,
        distillFocus: "PyTorch tensor 维度变换与梯度计算",
      })
    );
    app.vault.seedFile("broken-proj/.blockmind.json", "{ invalid json !!!");

    const merged = await readProjectLearningProfile(
      app as never,
      { id: "d2l-zh", name: "d2l-zh", rootPrefix: "d2l-zh" },
      DEFAULT_SETTINGS
    );
    expect(merged.teachingStyle).toBe("defense-drill");
    expect(merged.recallTopK).toBe(8);
    expect(merged.weakCardBoost).toBe(2.5);
    expect(merged.distillFocus).toBe("PyTorch tensor 维度变换与梯度计算");

    const fallback = await readProjectLearningProfile(
      app as never,
      { id: "broken-proj", name: "broken-proj", rootPrefix: "broken-proj" },
      DEFAULT_SETTINGS
    );
    expect(fallback.teachingStyle).toBe(DEFAULT_LEARNING_PROFILE.teachingStyle);

    const clamped = mergeLearningProfile(DEFAULT_LEARNING_PROFILE, {
      maxBridgeTokens: 5,
    });
    expect(clamped.maxBridgeTokens).toBe(150);
  });
});

import { describe, expect, it } from "vitest";
import { l2Normalize } from "../src/knowledge/embeddingClient";
import {
  KnowledgeHybridRetriever,
  traceConceptChain,
} from "../src/knowledge/hybridRetriever";
import { KnowledgeCard } from "../src/types/models";

function makeCard(partial: Partial<KnowledgeCard> & { cardId: string }): KnowledgeCard {
  return {
    schema: "blockmind-card/v1",
    projectId: "vault",
    headingPath: [],
    coreQuestion: "",
    conciseAnswer: "",
    concepts: [],
    misconceptions: [],
    links: [],
    mastery: "unassessed",
    origin: "obsidian",
    distilledMsgCount: 2,
    contentHash: partial.cardId,
    createdAt: "2026-12-17T08:00:00Z",
    updatedAt: "2026-12-17T08:00:00Z",
    ...partial,
  };
}

describe("KnowledgeHybridRetriever (Lexical + Concept/Link Graph + Vector RRF)", () => {
  it("fuses lexical BM25, 1-hop graph links, and pre-normalized Float32 vectors while reinforcing weak cards", () => {
    const retriever = new KnowledgeHybridRetriever();

    const baseCard = makeCard({
      cardId: "kc-gqa",
      threadId: "th-gqa",
      coreQuestion: "GQA 分组查询注意力下 KV 槽位池如何映射？",
      conciseAnswer: "12 个 Q 头按 q_h / 6 映射到 2 个 KV 头。",
      concepts: ["GQA", "KV Cache"],
      mastery: "mastered",
    });

    const swizzleWeakCard = makeCard({
      cardId: "kc-lds",
      threadId: "th-lds",
      coreQuestion: "XOR-Swizzle 如何消除 LDS Bank 冲突？",
      conciseAnswer: "通过 col ^ (row & 7) 双射映射到 32 个 4B Bank。",
      concepts: ["LDS Bank", "XOR-Swizzle", "GQA"],
      links: [
        {
          targetCardId: "kc-gqa",
          relation: "applies",
          reason: "配合 KV 槽位低延迟读取",
        },
      ],
      mastery: "shaky",
    });

    const semanticOnlyCard = makeCard({
      cardId: "kc-sem",
      threadId: "th-sem",
      coreQuestion: "显存带宽受限时的访存合并策略",
      conciseAnswer: "向量化读取对齐到 64B Cache Line。",
      concepts: ["Cache Line"],
      mastery: "learning",
    });

    retriever.upsertCard(baseCard, l2Normalize([0.9, 0.1, 0.0]));
    retriever.upsertCard(swizzleWeakCard, l2Normalize([0.7, 0.7, 0.0]));
    // High semantic alignment even without shared query keywords
    retriever.upsertCard(semanticOnlyCard, l2Normalize([0.1, 0.99, 0.0]));

    // 1. 2-way (no vector): GQA query recalls kc-gqa AND 1-hop linked shaky kc-lds
    const twoWay = retriever.search({
      projectId: "vault",
      query: "GQA KV 槽位 读取",
      topK: 3,
      minScore: 0.005,
      weakCardBoost: 1.35,
    });
    expect(twoWay.map((r) => r.card.cardId)).toContain("kc-gqa");
    expect(twoWay.map((r) => r.card.cardId)).toContain("kc-lds");

    // 2. 3-way (with queryVector aligned to semanticOnlyCard): vector channel surfaces kc-sem
    const threeWay = retriever.search({
      projectId: "vault",
      query: "优化",
      queryVector: l2Normalize([0.05, 0.99, 0.0]),
      topK: 3,
      minScore: 0.005,
      weakCardBoost: 1.35,
    });
    const semHit = threeWay.find((r) => r.card.cardId === "kc-sem");
    expect(semHit).toBeDefined();
    expect(semHit!.matchedVia).toContain("vector");

    // 3. Excludes current thread & already-bridged cards cleanly
    const excluded = retriever.search({
      projectId: "vault",
      query: "GQA KV Cache XOR-Swizzle",
      topK: 4,
      minScore: 0.005,
      weakCardBoost: 1.35,
      excludeThreadId: "th-gqa",
      excludeCardIds: new Set(["kc-lds"]),
    });
    expect(excluded.find((r) => r.card.cardId === "kc-gqa")).toBeUndefined();
    expect(excluded.find((r) => r.card.cardId === "kc-lds")).toBeUndefined();
  });

  it("traces prerequisite and extension chains via traceConceptChain and removes deleted cards", () => {
    const c1 = makeCard({
      cardId: "kc-1",
      coreQuestion: "什么是注意力缩放因子 sqrt(d_k)？",
      conciseAnswer: "防止点积方差随维度增大导致 softmax 梯度饱和。",
      concepts: ["Attention"],
    });
    const c2 = makeCard({
      cardId: "kc-2",
      coreQuestion: "Multi-Head Attention 与 GQA 的头数差异？",
      conciseAnswer: "GQA 多组 Query 共享更少 KV 头。",
      concepts: ["Attention", "GQA"],
      links: [{ targetCardId: "kc-1", relation: "prerequisite" }],
    });
    const c3 = makeCard({
      cardId: "kc-3",
      coreQuestion: "2-Head KV 静态槽位池实现",
      conciseAnswer: "复用 GQA 2 头分配 [28, 16, 2, 512, 128]。",
      concepts: ["KV Cache", "GQA"],
      links: [{ targetCardId: "kc-2", relation: "prerequisite" }],
    });

    const chain = traceConceptChain([c1, c2, c3], "vault", "kc-2", 2);
    expect(chain.prerequisites.map((e) => e.card.cardId)).toContain("kc-1");
    expect(chain.extensions.map((e) => e.card.cardId)).toContain("kc-3");

    const retriever = new KnowledgeHybridRetriever();
    retriever.upsertCard(c1);
    retriever.upsertCard(c2);
    retriever.removeCard("kc-1");
    expect(retriever.size).toBe(1);
    const hits = retriever.search({
      projectId: "vault",
      query: "softmax 梯度饱和",
      topK: 4,
      minScore: 0.005,
      weakCardBoost: 1.0,
    });
    expect(hits.find((h) => h.card.cardId === "kc-1")).toBeUndefined();
  });
});

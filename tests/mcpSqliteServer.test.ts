import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { l2Normalize } from "../src/knowledge/embeddingClient";
import { BlockMindMcpHandler } from "../src/mcp/server";
import {
  SqliteKnowledgeStore,
  buildSafeFtsQuery,
} from "../src/mcp/sqliteStore";
import { syncFromVault } from "../src/mcp/vaultSync";

const tempDirs: string[] = [];

function createTempVault(): {
  vaultDir: string;
  dbPath: string;
  store: SqliteKnowledgeStore;
} {
  const vaultDir = fs.mkdtempSync(path.join(os.tmpdir(), "blockmind-mcp-test-"));
  tempDirs.push(vaultDir);
  const dbDir = path.join(vaultDir, ".obsidian", "plugins", "obsidian-blockmind");
  fs.mkdirSync(dbDir, { recursive: true });
  const dbPath = path.join(dbDir, "knowledge.sqlite");
  const store = new SqliteKnowledgeStore(dbPath);
  return { vaultDir, dbPath, store };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("SqliteKnowledgeStore & BlockMind MCP Server", () => {
  it("sanitizes FTS5 queries, stores Float32 BLOB embeddings, and runs 3-way hybrid retrieval in SQLite", () => {
    expect(buildSafeFtsQuery('C++ / GQA: (KV-cache) * 6 "test"')).toContain(
      '"gqa"'
    );

    const { store } = createTempVault();
    try {
      store.upsertCard({
        schema: "blockmind-card/v1",
        cardId: "kc-sql-1",
        projectId: "vault",
        threadId: "th-sql-1",
        headingPath: ["KV"],
        coreQuestion: "postgsu_add_rmsnorm_exact_1536_kernel 如何消除发射开销？",
        conciseAnswer: "将 PostGSU 归约、残差相加与 RMSNorm 合入单核，每层收敛至 6 核。",
        concepts: ["postgsu_add_rmsnorm_exact_1536_kernel", "RMSNorm"],
        misconceptions: [],
        links: [],
        mastery: "learning",
        origin: "obsidian",
        distilledMsgCount: 2,
        contentHash: "h1",
        createdAt: "2026-12-17T08:00:00Z",
        updatedAt: "2026-12-17T08:00:00Z",
      });
      store.upsertCard({
        schema: "blockmind-card/v1",
        cardId: "kc-sql-2",
        projectId: "vault",
        threadId: "th-sql-2",
        headingPath: ["KV"],
        coreQuestion: "CUDA / HIP 图内解码与 UVA 锁页内存的配合机制？",
        conciseAnswer: "固定图捕获缓冲区地址，减少主机侧同步开销。",
        concepts: ["HIP Graph", "UVA"],
        misconceptions: [],
        links: [{ targetCardId: "kc-sql-1", relation: "extends" }],
        mastery: "mastered",
        origin: "obsidian",
        distilledMsgCount: 2,
        contentHash: "h2",
        createdAt: "2026-12-17T08:05:00Z",
        updatedAt: "2026-12-17T08:05:00Z",
      });

      store.upsertEmbedding(
        "kc-sql-1",
        "test::emb",
        "h1",
        l2Normalize([0.2, 0.98, 0.0])
      );
      store.upsertEmbedding(
        "kc-sql-2",
        "test::emb",
        "h2",
        l2Normalize([0.99, 0.05, 0.0])
      );

      const hits = store.searchHybrid({
        projectId: "vault",
        query: "postgsu_add_rmsnorm_exact_1536_kernel? (RMSNorm*)",
        queryVector: l2Normalize([0.95, 0.05, 0.0]),
        topK: 4,
        minScore: 0.005,
        weakCardBoost: 1.35,
      });

      expect(hits.map((h) => h.card.cardId)).toContain("kc-sql-1");
      const graphOrVecHit = hits.find((h) => h.card.cardId === "kc-sql-2");
      expect(graphOrVecHit).toBeDefined();
      expect(graphOrVecHit!.matchedVia).toContain("vector");
    } finally {
      store.close();
    }
  });

  it("handles end-to-end MCP JSON-RPC calls and bidirectional Vault Markdown <-> SQLite sync", async () => {
    const { vaultDir, dbPath, store } = createTempVault();
    try {
      fs.writeFileSync(
        path.join(vaultDir, ".blockmind.json"),
        JSON.stringify({
          teachingStyle: "feynman",
          distillFocus: "用直觉类比讲解算子融合",
          recallTopK: 4,
          weakCardBoost: 1.4,
        }),
        "utf8"
      );

      const handler = new BlockMindMcpHandler(
        {
          vaultDir,
          dbPath,
          threadFolder: "_ai_threads",
          memoryFileName: "_ai_memory.md",
        },
        store
      );

      const initReply = await handler.handleJsonRpc({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
      });
      expect((initReply?.result as { serverInfo?: { name: string } })?.serverInfo?.name).toBe(
        "blockmind-mcp"
      );

      const listReply = await handler.handleJsonRpc({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/list",
      });
      const tools = (listReply?.result as { tools: Array<{ name: string }> }).tools;
      expect(tools.map((t) => t.name)).toEqual([
        "recall_prior_qa",
        "trace_concept_chain",
        "distill_qa",
        "list_knowledge_cards",
        "update_card_mastery",
        "get_project_profile",
        "sync_vault",
        "configure_learning_profile",
        "open_workbench",
        "app_workbench_state",
        "app_get_card",
        "app_mutate_card",
        "app_save_config",
      ]);

      // 1. distill_qa writes through to Vault Markdown card + SQLite
      const d1 = await handler.handleJsonRpc({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "distill_qa",
          arguments: {
            card_id: "kc-mcp-1",
            project_id: "vault",
            source_path: "notes/attn.md",
            core_question: "什么是 FlashAttention 分块 Tiling 原理？",
            concise_answer:
              "利用 Online Softmax 在 SRAM 内分块归约 QK^T 与 V，避免 O(N^2) HBM 读写。",
            concepts: ["FlashAttention", "Online Softmax", "SRAM"],
            misconceptions: ["容易忽略 rescaling 修正系数"],
            mastery: "shaky",
          },
        },
      });
      expect((d1?.result as { isError: boolean }).isError).toBe(false);
      const mdPath = path.join(
        vaultDir,
        "_ai_threads",
        "_knowledge",
        "vault",
        "kc-mcp-1.md"
      );
      expect(fs.existsSync(mdPath)).toBe(true);

      // 2. Second card linked to first
      await handler.callTool("distill_qa", {
        card_id: "kc-mcp-2",
        project_id: "vault",
        core_question: "为什么短 Prefill 要合并 LDS 注意力核？",
        concise_answer: "延续 FlashAttention 思路，在片上 LDS 内零溢出完成归约。",
        concepts: ["LDS", "Prefill", "FlashAttention"],
        links: [
          {
            targetCardId: "kc-mcp-1",
            relation: "prerequisite",
            reason: "分块归约理论基础",
          },
        ],
      });

      // 3. recall_prior_qa surfaces both cards + project feynman teaching instruction
      const recall = await handler.callTool("recall_prior_qa", {
        query: "LDS 分块 归约 FlashAttention",
        project_id: "vault",
      });
      expect(recall.text).toContain("大白话");
      expect(recall.text).toContain("kc-mcp-1");

      // 4. trace_concept_chain finds prerequisite link
      const chain = await handler.callTool("trace_concept_chain", {
        query_or_card_id: "kc-mcp-2",
        project_id: "vault",
      });
      expect(chain.text).toContain("前置基础");
      expect(chain.text).toContain("kc-mcp-1");

      // 5. Update mastery & misconception via MCP writes back to Vault Markdown
      await handler.callTool("update_card_mastery", {
        card_id: "kc-mcp-1",
        mastery: "mastered",
        add_misconception: "注意因果掩码分块边界",
      });
      expect(fs.readFileSync(mdPath, "utf8")).toContain('"mastered"');

      // 6. Deleting the Markdown file from Vault removes it cleanly on next syncFromVault
      fs.unlinkSync(mdPath);
      const syncStats = syncFromVault(vaultDir, "_ai_threads", store);
      expect(syncStats.removed).toBe(1);
      expect(store.getCard("kc-mcp-1")).toBeNull();
    } finally {
      store.close();
    }
  });
});

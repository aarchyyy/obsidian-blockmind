import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  BlockMindMcpHandler,
  MCP_TOOL_DEFINITIONS,
} from "../src/mcp/server";
import { SqliteKnowledgeStore } from "../src/mcp/sqliteStore";
import {
  WORKBENCH_MIME_TYPE,
  WORKBENCH_RESOURCE_URI,
} from "../src/mcp/workbenchAsset";

const tmpDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const d of tmpDirs.splice(0)) {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

describe("MCP App resources, dual-scope tools, and app-only workbench APIs", () => {
  it("declares resources capability, serves ui:// HTML, and marks app-only visibility", async () => {
    const homeDir = makeTempDir("bm-home-");
    const vaultDir = path.join(homeDir, "vault");
    fs.mkdirSync(vaultDir, { recursive: true });
    const dbPath = path.join(homeDir, "knowledge.sqlite");
    const store = new SqliteKnowledgeStore(dbPath);
    const handler = new BlockMindMcpHandler(
      {
        vaultDir,
        dbPath,
        threadFolder: "_ai_threads",
        memoryFileName: "_ai_memory.md",
        dynamicScope: true,
        homeDir,
      },
      store
    );

    try {
      const init = (await handler.handleJsonRpc({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-03-26" },
      })) as { result: { capabilities: Record<string, unknown> } };
      expect(init.result.capabilities.resources).toBeDefined();
      expect(init.result.capabilities.tools).toBeDefined();

      const resList = (await handler.handleJsonRpc({
        jsonrpc: "2.0",
        id: 2,
        method: "resources/list",
      })) as { result: { resources: Array<{ uri: string; mimeType: string }> } };
      expect(resList.result.resources[0].uri).toBe(WORKBENCH_RESOURCE_URI);
      expect(resList.result.resources[0].mimeType).toBe(WORKBENCH_MIME_TYPE);

      const resRead = (await handler.handleJsonRpc({
        jsonrpc: "2.0",
        id: 3,
        method: "resources/read",
        params: { uri: WORKBENCH_RESOURCE_URI },
      })) as { result: { contents: Array<{ mimeType: string; text: string }> } };
      expect(resRead.result.contents[0].mimeType).toBe(WORKBENCH_MIME_TYPE);
      expect(resRead.result.contents[0].text).toContain("<!doctype html>");

      const openTool = MCP_TOOL_DEFINITIONS.find((t) => t.name === "open_workbench");
      expect(openTool?._meta?.ui).toEqual({ resourceUri: WORKBENCH_RESOURCE_URI });
      const appOnly = MCP_TOOL_DEFINITIONS.filter((t) => t.name.startsWith("app_"));
      expect(appOnly.length).toBe(4);
      for (const t of appOnly) {
        expect(t._meta?.ui).toEqual({ visibility: ["app"] });
      }
    } finally {
      handler.close();
    }
  });

  it("supports cross-project bridging, custom cardTemplate sections, and app mutations", async () => {
    const homeDir = makeTempDir("bm-home-");
    const repoA = makeTempDir("bm-alpha-");
    const repoB = makeTempDir("bm-beta-");
    const vaultDir = path.join(homeDir, "vault");
    fs.mkdirSync(vaultDir, { recursive: true });
    const dbPath = path.join(homeDir, "knowledge.sqlite");
    const store = new SqliteKnowledgeStore(dbPath);
    const handler = new BlockMindMcpHandler(
      {
        vaultDir,
        dbPath,
        threadFolder: "_ai_threads",
        memoryFileName: "_ai_memory.md",
        dynamicScope: true,
        homeDir,
      },
      store
    );

    try {
      // Configure codebase preset on repoA
      const cfgRes = await handler.callTool("configure_learning_profile", {
        scope: "project",
        workspace_path: repoA,
        preset: "codebase",
        project_id: "proj-alpha",
      });
      expect(cfgRes.isError).toBeFalsy();
      expect(fs.existsSync(path.join(repoA, ".blockmind.json"))).toBe(true);

      // Distill card in repoA with custom_sections
      const dA = await handler.callTool("distill_qa", {
        workspace_path: repoA,
        core_question: "Attention 中的缩放因子 sqrt(d_k) 为什么必要？",
        concise_answer: "防止点积方差随维度线性增长导致 Softmax 梯度消失。",
        concepts: ["Scaled Dot-Product Attention", "Softmax"],
        misconceptions: ["误以为只是为了让数值好看"],
        custom_sections: "## 核心调用链与边界\n- attention_scores = QK^T / sqrt(d_k)",
        mastery: "shaky",
      });
      expect(dA.isError).toBeFalsy();
      const cardAId = (dA.structured as { card: { cardId: string } }).card.cardId;

      // Cross-project recall from repoB finds card in proj-alpha
      const recallCross = await handler.callTool("recall_prior_qa", {
        workspace_path: repoB,
        query: "Softmax 梯度消失 Attention",
        cross_project: true,
      });
      const hits = (recallCross.structured as { hits: Array<{ card: { cardId: string } }> }).hits;
      expect(hits.some((h) => h.card.cardId === cardAId)).toBe(true);

      // Workbench state & app_mutate_card update + delete
      const wb = await handler.callTool("open_workbench", {
        workspace_path: repoA,
        tab: "cards",
      });
      const wbState = wb.structured as {
        cards: Array<{ cardId: string; customSections: string }>;
        graph: { nodes: unknown[] };
      };
      expect(wbState.cards.length).toBe(1);
      expect(wbState.cards[0].customSections).toContain("核心调用链与边界");
      expect(wbState.graph.nodes.length).toBe(1);

      const upd = await handler.callTool("app_mutate_card", {
        action: "update",
        card_id: cardAId,
        workspace_path: repoA,
        mastery: "mastered",
      });
      expect((upd.structured as { card: { mastery: string } }).card.mastery).toBe(
        "mastered"
      );

      const del = await handler.callTool("app_mutate_card", {
        action: "delete",
        card_id: cardAId,
        workspace_path: repoA,
      });
      expect((del.structured as { deleted: boolean }).deleted).toBe(true);
    } finally {
      handler.close();
    }
  });
});

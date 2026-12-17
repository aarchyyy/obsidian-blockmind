import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { renderConceptGraphSvg } from "../src/app/graphRenderer";
import { resolveWorkspaceScope } from "../src/mcp/scopeResolver";
import { BlockMindMcpHandler } from "../src/mcp/server";
import { SqliteKnowledgeStore } from "../src/mcp/sqliteStore";
import { writeCardToVault } from "../src/mcp/vaultSync";
import type { KnowledgeCard } from "../src/types/models";

const tmpDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function createDynamicHandler(homeDir: string): BlockMindMcpHandler {
  const vaultDir = path.join(homeDir, "vault");
  fs.mkdirSync(vaultDir, { recursive: true });
  const dbPath = path.join(homeDir, "knowledge.sqlite");
  const store = new SqliteKnowledgeStore(dbPath);
  return new BlockMindMcpHandler(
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
}

afterEach(() => {
  for (const d of tmpDirs.splice(0)) {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

describe("End-to-end real user learning journeys (Antigravity + Codex)", () => {
  it("Journey 1 & 2: cold-start codebase study, custom template, zero git pollution, cross-project bridge & chain", async () => {
    const homeDir = makeTempDir("bm-j1-home-");
    const repoRust = makeTempDir("rust-async-lab-");
    const repoTokio = makeTempDir("tokio-runtime-");
    const handler = createDynamicHandler(homeDir);

    try {
      // Configure codebase preset + default tags on repoRust
      const cfg = await handler.callTool("configure_learning_profile", {
        scope: "project",
        workspace_path: repoRust,
        preset: "codebase",
        project_id: "rust-async-lab",
        card_template: {
          defaultTags: ["Rust", "Async"],
          customDistillPrompt: "突出内存安全不变量",
          extraSections: [
            {
              heading: "## 核心调用链与边界",
              prompt: "记录关键 trait 与安全边界",
              required: true,
            },
          ],
        },
      });
      expect(cfg.isError).toBeFalsy();

      // Distill card with duplicate-case concepts & custom section
      const d1 = await handler.callTool("distill_qa", {
        workspace_path: repoRust,
        core_question: "Rust 中 Pin<P> 如何保证自引用 Future 不被移动？",
        concise_answer:
          "Pin 通过类型系统阻止获取 &mut T（除非 T: Unpin），从而保证 poll 之后内存地址恒定。",
        concepts: ["Pin", "pin", "Unpin", "Future"],
        misconceptions: ["误以为 Pin 会把数据分配到堆上"],
        custom_sections:
          "## 核心调用链与边界\n- Future::poll(self: Pin<&mut Self>, cx: &mut Context)",
        mastery: "shaky",
      });
      expect(d1.isError).toBeFalsy();
      const card1 = (d1.structured as { card: KnowledgeCard }).card;
      expect(card1.concepts).toEqual(["Pin", "Unpin", "Future", "Rust", "Async"]);
      // Zero git pollution in repoRust (_ai_threads not created inside repo)
      expect(fs.existsSync(path.join(repoRust, "_ai_threads"))).toBe(false);

      // Search inside custom_sections via FTS5
      const customSearch = await handler.callTool("recall_prior_qa", {
        workspace_path: repoRust,
        query: "Future::poll Context",
      });
      expect(
        (customSearch.structured as { hits: Array<{ card: KnowledgeCard }> }).hits
          .length
      ).toBeGreaterThan(0);

      // Journey 2: Switch to brand-new repoTokio (0 local cards)
      // Strict isolation when cross_project: false
      const strictRecall = await handler.callTool("recall_prior_qa", {
        workspace_path: repoTokio,
        query: "Pin Unpin Future 移动",
        cross_project: false,
      });
      expect(
        (strictRecall.structured as { hits: unknown[] }).hits.length
      ).toBe(0);

      // Automatic cross-project fallback when cross_project omitted in global mode
      const autoFallback = await handler.callTool("recall_prior_qa", {
        workspace_path: repoTokio,
        query: "Pin Unpin Future 移动",
      });
      const fbStruct = autoFallback.structured as {
        hits: Array<{ card: KnowledgeCard }>;
        crossProjectFallback: boolean;
      };
      expect(fbStruct.crossProjectFallback).toBe(true);
      expect(fbStruct.hits[0].card.cardId).toBe(card1.cardId);
      expect(autoFallback.text).toContain("跨项目回退召回");

      // Distill card in repoTokio linking prerequisite -> card1 in repoRust
      const d2 = await handler.callTool("distill_qa", {
        workspace_path: repoTokio,
        project_id: "tokio-runtime",
        core_question: "Tokio JoinHandle 为什么要求 Future: Send + 'static？",
        concise_answer:
          "工作窃取调度器可能将任务在线程间迁移，且任务生命周期可能超过派发栈帧。",
        concepts: ["Tokio", "Work-Stealing", "Future"],
        links: [
          {
            targetCardId: card1.cardId,
            relation: "prerequisite",
            reason: "理解 Future poll 与 Pin 约束",
          },
        ],
        mastery: "learning",
      });
      const card2 = (d2.structured as { card: KnowledgeCard }).card;

      // Cross-project trace_concept_chain resolves prerequisite across projects!
      const chainRes = await handler.callTool("trace_concept_chain", {
        workspace_path: repoTokio,
        query_or_card_id: card2.cardId,
        depth: 2,
      });
      const chain = chainRes.structured as {
        prerequisites: Array<{ card: KnowledgeCard }>;
      };
      expect(chain.prerequisites.some((e) => e.card.cardId === card1.cardId)).toBe(
        true
      );

      // Workbench opened on empty workspace exposes workspaceProjectId & all projects
      const emptyRepo = makeTempDir("brand-new-empty-");
      const wb = await handler.callTool("open_workbench", {
        workspace_path: emptyRepo,
      });
      const wbSc = wb.structured as {
        scope: { workspaceProjectId: string };
        projects: Array<{ projectId: string; total: number }>;
        masteryCounts: Record<string, number>;
      };
      expect(wbSc.scope.workspaceProjectId).toBe(path.basename(emptyRepo));
      expect(wbSc.projects.length).toBe(2);
      expect(wbSc.masteryCounts.shaky).toBe(0);
    } finally {
      handler.close();
    }
  });

  it("Journey 3 & 4: mastery quiz evolution + concurrent Antigravity & Codex shared hub sync", async () => {
    const homeDir = makeTempDir("bm-j34-home-");
    const repo = makeTempDir("distributed-sys-");

    // Simulate two independent host processes (Antigravity + Codex) sharing ~/.blockmind
    const agyHandler = createDynamicHandler(homeDir);
    const codexHandler = createDynamicHandler(homeDir);

    try {
      // Codex distills a card
      const created = await codexHandler.callTool("distill_qa", {
        workspace_path: repo,
        project_id: "dist-sys",
        core_question: "Raft 论文 Figure 8 为什么禁止直接提交旧任期的日志？",
        concise_answer:
          "只靠多数派复制旧任期日志仍可能被更高任期 Leader 覆盖，必须通过提交当前任期日志间接提交。",
        concepts: ["Raft", "Figure 8", "Log Commitment"],
        mastery: "shaky",
      });
      const cardId = (created.structured as { card: KnowledgeCard }).card.cardId;

      // Antigravity immediately sees Codex's card without manual sync_vault
      const agyRecall = await agyHandler.callTool("recall_prior_qa", {
        workspace_path: repo,
        project_id: "dist-sys",
        query: "Raft Figure 8 旧任期日志提交",
      });
      expect(
        (agyRecall.structured as { hits: Array<{ card: KnowledgeCard }> }).hits
          .some((h) => h.card.cardId === cardId)
      ).toBe(true);

      // Quiz fails first -> adds misconception; second quiz succeeds -> mastered
      await agyHandler.callTool("update_card_mastery", {
        workspace_path: repo,
        card_id: cardId,
        mastery: "shaky",
        add_misconception: "忽略了新 Leader 选举只比较最后一条日志的任期与索引",
      });
      await agyHandler.callTool("update_card_mastery", {
        workspace_path: repo,
        card_id: cardId,
        mastery: "mastered",
      });

      // Codex immediately sees mastered status and recorded misconception
      const codexList = await codexHandler.callTool("list_knowledge_cards", {
        workspace_path: repo,
        project_id: "dist-sys",
        mastery: "mastered",
      });
      const cards = (codexList.structured as { cards: KnowledgeCard[] }).cards;
      expect(cards.length).toBe(1);
      expect(cards[0].misconceptions).toContain(
        "忽略了新 Leader 选举只比较最后一条日志的任期与索引"
      );
    } finally {
      agyHandler.close();
      codexHandler.close();
    }
  });

  it("Journey 5: clearing optional config fields, switching vaultPath, invalid path guard, and Obsidian auto-detection", async () => {
    const homeDir = makeTempDir("bm-j5-home-");
    const handler = createDynamicHandler(homeDir);

    try {
      // Set customBridgeInstruction then clear it via configure_learning_profile & app_save_config
      await handler.callTool("configure_learning_profile", {
        scope: "global",
        custom_bridge_instruction: "总是先给反例",
      });
      let prof = await handler.callTool("get_project_profile", {});
      expect(
        (prof.structured as { profile: { customBridgeInstruction?: string } })
          .profile.customBridgeInstruction
      ).toBe("总是先给反例");

      await handler.callTool("configure_learning_profile", {
        scope: "global",
        custom_bridge_instruction: "",
      });
      prof = await handler.callTool("get_project_profile", {});
      expect(
        (prof.structured as { profile: { customBridgeInstruction?: string } })
          .profile.customBridgeInstruction
      ).toBeUndefined();

      // Reject bogus non-existent parent vault_path
      const badVault = await handler.callTool("app_save_config", {
        scope: "global",
        vault_path: "/nonexistent_parent_bm_xyz_999/sub/vault",
      });
      expect(badVault.isError).toBe(true);

      // Switch global vaultPath to a new non-Obsidian directory containing a pre-existing card
      const altVault = makeTempDir("bm-alt-hub-");
      const seeded: KnowledgeCard = {
        schema: "blockmind-card/v1",
        cardId: "kc-alt-1",
        projectId: "vault",
        headingPath: [],
        coreQuestion: "替代知识库测试卡",
        conciseAnswer: "验证 StoreRegistry 切换 vaultDir 后立即重扫新库。",
        concepts: ["StoreRegistry"],
        misconceptions: [],
        links: [],
        mastery: "learning",
        origin: "obsidian",
        distilledMsgCount: 2,
        contentHash: "",
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      };
      writeCardToVault(altVault, "_ai_threads", seeded);

      const bindRes = await handler.callTool("app_save_config", {
        scope: "global",
        vault_path: altVault,
        profile: { preset: "feynman" },
      });
      expect(bindRes.isError).toBeFalsy();

      const wbAfterSwitch = await handler.callTool("app_workbench_state", {});
      const switchedCards = (
        wbAfterSwitch.structured as { cards: Array<{ cardId: string }> }
      ).cards;
      expect(switchedCards.some((c) => c.cardId === "kc-alt-1")).toBe(true);

      // Auto-detect Obsidian Vault that has plugin data.json even before _ai_threads exists
      const freshObsVault = makeTempDir("bm-fresh-obs-");
      fs.mkdirSync(
        path.join(freshObsVault, ".obsidian", "plugins", "obsidian-blockmind"),
        { recursive: true }
      );
      fs.writeFileSync(
        path.join(
          freshObsVault,
          ".obsidian",
          "plugins",
          "obsidian-blockmind",
          "data.json"
        ),
        JSON.stringify({ threadFolder: "_ai_threads" }),
        "utf8"
      );
      const obsScope = resolveWorkspaceScope({
        workspacePath: freshObsVault,
        homeDir,
      });
      expect(obsScope.mode).toBe("local");
      expect(obsScope.isObsidianVault).toBe(true);
    } finally {
      handler.close();
    }
  });

  it("Journey 6 & 7: special technical symbols, Chinese project paths, and SVG graph geometry integrity", async () => {
    const homeDir = makeTempDir("bm-j67-home-");
    const cnWorkspace = path.join(makeTempDir("bm-cn-root-"), "机器学习_论文精读");
    fs.mkdirSync(cnWorkspace, { recursive: true });
    const handler = createDynamicHandler(homeDir);

    try {
      const d = await handler.callTool("distill_qa", {
        workspace_path: cnWorkspace,
        core_question: 'C++ std::vector<int> 与 O(n log n) 及 Q*K^T / sqrt(d_k) 符号测试',
        concise_answer:
          '验证含引号 "foo-bar:baz"、尖括号、运算符和中文路径时 FTS5 查询与落盘零报错。',
        concepts: ["std::vector<int>", "Q*K^T/sqrt(d_k)", "O(n log n)"],
        mastery: "learning",
      });
      expect(d.isError).toBeFalsy();

      const q = await handler.callTool("recall_prior_qa", {
        workspace_path: cnWorkspace,
        query: 'std::vector<int> "foo-bar:baz" Q*K^T / sqrt(d_k) + O(n log n)',
      });
      expect(q.isError).toBeFalsy();
      expect(
        (q.structured as { hits: unknown[] }).hits.length
      ).toBeGreaterThan(0);

      // SVG graph renderer integrity across empty, single, and cyclic multi-node graphs
      expect(renderConceptGraphSvg([], [], null)).toContain("empty-state");
      const svg = renderConceptGraphSvg(
        [
          {
            id: "c1",
            projectId: "p",
            label: "Scaled Dot-Product Attention 缩放机制原理",
            mastery: "shaky",
            concepts: ["Attention"],
            updatedAt: "2026-01-01",
          },
          {
            id: "c2",
            projectId: "p",
            label: "FlashAttention 分块 IO 感知",
            mastery: "mastered",
            concepts: ["Attention", "SRAM"],
            updatedAt: "2026-01-01",
          },
        ],
        [
          { source: "c2", target: "c1", relation: "prerequisite" },
          { source: "c1", target: "c2", relation: "extends" },
        ],
        "c1"
      );
      expect(svg).toContain("<svg");
      expect(svg).toContain('marker-end="url(#bm-arrow)"');
      expect(svg).not.toContain("NaN");
      expect(svg).not.toContain("Infinity");
    } finally {
      handler.close();
    }
  });
});

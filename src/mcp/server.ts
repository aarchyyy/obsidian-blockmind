import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  computeCardContentHash,
} from "../knowledge/cardFormat";
import {
  QueryEmbeddingCache,
  fetchEmbeddingVector,
} from "../knowledge/embeddingClient";
import { RELATION_LABELS } from "../knowledge/hybridRetriever";
import {
  TEACHING_STYLE_INSTRUCTIONS,
} from "../knowledge/profileSchema";
import type {
  CardLinkRelation,
  KnowledgeCard,
  KnowledgeCardLink,
  MasteryStatus,
  ProjectScopeMode,
  ProviderConfig,
  ProviderKind,
} from "../types/models";
import { deriveCardIdForThread, generateCardId } from "../utils/id";
import { normalizeVaultPath } from "../utils/paths";
import { SqliteKnowledgeStore } from "./sqliteStore";
import {
  readProjectContextFromDisk,
  syncFromVault,
  writeCardToVault,
} from "./vaultSync";

export interface McpServerConfig {
  vaultDir: string;
  dbPath: string;
  threadFolder: string;
  memoryFileName: string;
  projectScopeMode?: ProjectScopeMode;
  customProjectFolders?: string[];
  embeddingProvider?: ProviderConfig;
  embeddingModel?: string;
}

function clampMcpInt(
  raw: unknown,
  fallback: number,
  min: number,
  max: number
): number {
  const n = Number(raw);
  if (!Number.isFinite(n) || Number.isNaN(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

function deriveProjectIdFromConfig(
  sourcePath: string | undefined,
  config: McpServerConfig
): string {
  if (!sourcePath) return "vault";
  const norm = normalizeVaultPath(sourcePath);
  const mode = config.projectScopeMode || "whole-vault";
  if (mode === "whole-vault") return "vault";
  if (mode === "top-level-folders") {
    const idx = norm.indexOf("/");
    return idx <= 0 ? "_root" : norm.slice(0, idx);
  }
  const sorted = (config.customProjectFolders || [])
    .map((f) => normalizeVaultPath(f))
    .filter(Boolean)
    .sort((a, b) => b.length - a.length);
  for (const folder of sorted) {
    if (norm === folder || norm.startsWith(`${folder}/`)) {
      return folder;
    }
  }
  return "vault-default";
}

function readObsidianPluginData(vaultDir: string): {
  threadFolder?: string;
  memoryFileName?: string;
  projectScopeMode?: ProjectScopeMode;
  customProjectFolders?: string[];
  embeddingProvider?: ProviderConfig;
  embeddingModel?: string;
} {
  const candidates = [
    path.join(vaultDir, ".obsidian", "plugins", "obsidian-blockmind", "data.json"),
    path.join(vaultDir, ".obsidian", "plugins", "blockmind", "data.json"),
  ];
  for (const dataFile of candidates) {
    try {
      if (!fs.existsSync(dataFile)) continue;
      const raw = JSON.parse(fs.readFileSync(dataFile, "utf8")) as {
        threadFolder?: string;
        memoryFileName?: string;
        projectScopeMode?: ProjectScopeMode;
        customProjectFolders?: string[];
        providers?: ProviderConfig[];
        learningProfile?: {
          embedding?: { enabled?: boolean; providerId?: string; model?: string };
        };
      };
      const embCfg = raw.learningProfile?.embedding;
      let embProvider: ProviderConfig | undefined;
      if (embCfg?.enabled && embCfg.providerId && Array.isArray(raw.providers)) {
        embProvider = raw.providers.find((p) => p.id === embCfg.providerId);
      }
      return {
        threadFolder: raw.threadFolder?.trim() || undefined,
        memoryFileName: raw.memoryFileName?.trim() || undefined,
        projectScopeMode: raw.projectScopeMode,
        customProjectFolders: Array.isArray(raw.customProjectFolders)
          ? raw.customProjectFolders
          : undefined,
        embeddingProvider: embProvider,
        embeddingModel: embCfg?.enabled ? embCfg.model?.trim() : undefined,
      };
    } catch {
      // Ignore malformed plugin data.json
    }
  }
  return {};
}

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

interface McpToolDescriptor {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

const VALID_MASTERY = new Set<MasteryStatus>([
  "unassessed",
  "learning",
  "shaky",
  "mastered",
]);

const VALID_RELATIONS = new Set<CardLinkRelation>([
  "prerequisite",
  "extends",
  "contrasts",
  "applies",
]);

export const MCP_TOOL_DEFINITIONS: McpToolDescriptor[] = [
  {
    name: "recall_prior_qa",
    description:
      "在项目已蒸馏问答数据库中进行混合检索（SQLite FTS5 + 概念依赖图谱 + 可选向量 RRF），召回历史核心问题、结论与易错点，用于以旧带新。",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "当前新问题或概念关键字" },
        project_id: {
          type: "string",
          description: "项目 ID（whole-vault 模式默认 vault）",
        },
        concept: { type: "string", description: "可选按概念标签过滤" },
        mastery: {
          type: "string",
          description: "可选掌握度过滤: unassessed|learning|shaky|mastered",
        },
        top_k: { type: "number", description: "返回条数 (1-8，默认 4)" },
      },
      required: ["query"],
    },
  },
  {
    name: "trace_concept_chain",
    description:
      "围绕某个概念关键字或知识卡 ID 追溯前置基础与延伸应用链条，帮助串讲多阶段知识演化。",
    inputSchema: {
      type: "object",
      properties: {
        query_or_card_id: { type: "string" },
        project_id: { type: "string" },
        depth: { type: "number", description: "图谱遍历跳数 (1-3，默认 2)" },
      },
      required: ["query_or_card_id"],
    },
  },
  {
    name: "distill_qa",
    description:
      "将一次学习/开发问答由宿主 Agent 提炼后直接存入项目知识数据库（同步写入 Vault Markdown 卡片与 SQLite FTS5），零额外模型开销。",
    inputSchema: {
      type: "object",
      properties: {
        card_id: { type: "string", description: "可选，更新既有卡片时传入" },
        thread_id: { type: "string", description: "可选关联 BlockMind 线程 ID" },
        project_id: { type: "string", description: "默认 vault" },
        source_path: { type: "string", description: "关联笔记相对路径" },
        block_id: { type: "string", description: "关联段落/单元格 ID" },
        core_question: { type: "string", description: "一句话核心问题" },
        concise_answer: { type: "string", description: "精炼核心结论与要点" },
        concepts: {
          type: "array",
          items: { type: "string" },
          description: "关键术语或代码符号",
        },
        misconceptions: {
          type: "array",
          items: { type: "string" },
          description: "易错点或误区",
        },
        links: {
          type: "array",
          items: {
            type: "object",
            properties: {
              targetCardId: { type: "string" },
              relation: {
                type: "string",
                enum: ["prerequisite", "extends", "contrasts", "applies"],
              },
              reason: { type: "string" },
            },
            required: ["targetCardId", "relation"],
          },
        },
        mastery: {
          type: "string",
          enum: ["unassessed", "learning", "shaky", "mastered"],
        },
      },
      required: ["core_question", "concise_answer"],
    },
  },
  {
    name: "list_knowledge_cards",
    description:
      "浏览项目蒸馏知识卡，可按掌握度（如筛选薄弱卡 learning/shaky）或概念过滤。",
    inputSchema: {
      type: "object",
      properties: {
        project_id: { type: "string" },
        mastery: { type: "string" },
        concept: { type: "string" },
        limit: { type: "number" },
      },
    },
  },
  {
    name: "update_card_mastery",
    description:
      "更新知识卡的掌握度、补充易错点或建立与其他卡片的有向知识关联。",
    inputSchema: {
      type: "object",
      properties: {
        card_id: { type: "string" },
        mastery: {
          type: "string",
          enum: ["unassessed", "learning", "shaky", "mastered"],
        },
        add_misconception: { type: "string" },
        add_link: {
          type: "object",
          properties: {
            targetCardId: { type: "string" },
            relation: {
              type: "string",
              enum: ["prerequisite", "extends", "contrasts", "applies"],
            },
            reason: { type: "string" },
          },
          required: ["targetCardId", "relation"],
        },
      },
      required: ["card_id"],
    },
  },
  {
    name: "get_project_profile",
    description:
      "获取当前项目的定制学习配置档 (.blockmind.json) 与可控项目记忆 (_ai_memory.md)。",
    inputSchema: {
      type: "object",
      properties: {
        project_id: { type: "string" },
      },
    },
  },
  {
    name: "sync_vault",
    description:
      "触发 Vault `_ai_threads/_knowledge/` 与本地 SQLite 引擎双向增量同步，并返回知识库统计。",
    inputSchema: {
      type: "object",
      properties: {
        project_id: { type: "string" },
      },
    },
  },
];

/**
 * Pure request handler for BlockMind MCP (testable without spawning stdio subprocesses).
 */
export class BlockMindMcpHandler {
  private syncedOnce = false;
  private queryEmbeddingCache = new QueryEmbeddingCache(32);

  constructor(
    private config: McpServerConfig,
    private sqliteStore: SqliteKnowledgeStore
  ) {}

  private ensureSynced(force = false): void {
    if (!this.syncedOnce || force) {
      syncFromVault(
        this.config.vaultDir,
        this.config.threadFolder,
        this.sqliteStore,
        { force }
      );
      this.syncedOnce = true;
    }
  }

  private async maybeEmbedQuery(text: string): Promise<Float32Array | null> {
    if (
      !this.config.embeddingProvider ||
      !this.config.embeddingModel?.trim()
    ) {
      return null;
    }
    const cacheKey = `${this.config.embeddingProvider.id}::${this.config.embeddingModel}::${text.trim()}`;
    const cached = this.queryEmbeddingCache.get(cacheKey);
    if (cached) return cached;
    const vec = await fetchEmbeddingVector(
      this.config.embeddingProvider,
      this.config.embeddingModel,
      text,
      { timeoutMs: 8000 }
    );
    if (vec) {
      this.queryEmbeddingCache.set(cacheKey, vec);
    }
    return vec;
  }

  private async maybeEmbedCard(card: KnowledgeCard): Promise<void> {
    if (
      !this.config.embeddingProvider ||
      !this.config.embeddingModel?.trim()
    ) {
      return;
    }
    const modelKey = `${this.config.embeddingProvider.id}::${this.config.embeddingModel}`;
    const existing = this.sqliteStore.getEmbedding(card.cardId);
    if (
      existing &&
      existing.modelKey === modelKey &&
      existing.contentHash === card.contentHash
    ) {
      return;
    }
    const text = `${card.coreQuestion}\n${card.conciseAnswer}\n${card.concepts.join(" ")}`;
    const vec = await fetchEmbeddingVector(
      this.config.embeddingProvider,
      this.config.embeddingModel,
      text
    );
    if (vec) {
      this.sqliteStore.upsertEmbedding(
        card.cardId,
        modelKey,
        card.contentHash,
        vec
      );
    }
  }

  async handleJsonRpc(req: JsonRpcRequest): Promise<Record<string, unknown> | null> {
    const { id, method, params } = req;

    if (method === "notifications/initialized" || method === "notifications/cancelled") {
      return null;
    }

    if (id === undefined) {
      return null;
    }

    try {
      if (method === "initialize") {
        this.ensureSynced();
        const clientProto =
          typeof params?.protocolVersion === "string" &&
          params.protocolVersion.trim()
            ? params.protocolVersion.trim()
            : "2024-11-05";
        return {
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion: clientProto,
            capabilities: { tools: {} },
            serverInfo: {
              name: "blockmind-mcp",
              version: "0.2.0",
            },
          },
        };
      }

      if (method === "ping") {
        return { jsonrpc: "2.0", id, result: {} };
      }

      if (method === "tools/list") {
        return {
          jsonrpc: "2.0",
          id,
          result: { tools: MCP_TOOL_DEFINITIONS },
        };
      }

      if (method === "tools/call") {
        const toolName = String(params?.name || "");
        const args = (params?.arguments as Record<string, unknown>) || {};
        const toolOut = await this.callTool(toolName, args);
        return {
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: toolOut.text }],
            structuredContent: toolOut.structured,
            isError: toolOut.isError ?? false,
          },
        };
      }

      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `Method not found: ${method}` },
      };
    } catch (err) {
      return {
        jsonrpc: "2.0",
        id,
        error: {
          code: -32603,
          message: err instanceof Error ? err.message : String(err),
        },
      };
    }
  }

  async callTool(
    name: string,
    args: Record<string, unknown>
  ): Promise<{ text: string; structured?: unknown; isError?: boolean }> {
    const explicitProjectId =
      typeof args.project_id === "string" && args.project_id.trim()
        ? args.project_id.trim()
        : undefined;
    const projectId =
      explicitProjectId ||
      deriveProjectIdFromConfig(
        typeof args.source_path === "string" ? args.source_path : undefined,
        this.config
      ) ||
      "vault";

    if (name === "sync_vault") {
      const stats = syncFromVault(
        this.config.vaultDir,
        this.config.threadFolder,
        this.sqliteStore,
        { force: Boolean(args.force) }
      );
      this.syncedOnce = true;
      const dbStats = this.sqliteStore.getStats(explicitProjectId);
      return {
        text: `同步完成：扫描 ${stats.scanned} 个卡片，更新 ${stats.upserted}，清理 ${stats.removed}；当前库共 ${dbStats.total} 张卡（待巩固 ${dbStats.weak}）。`,
        structured: { sync: stats, db: dbStats },
      };
    }

    // Keep SQLite fresh before read/write tools
    this.ensureSynced(true);

    if (name === "get_project_profile") {
      const ctx = readProjectContextFromDisk(
        this.config.vaultDir,
        projectId,
        this.config.memoryFileName
      );
      const summary = [
        `项目: ${projectId}`,
        `教学风格: ${ctx.profile.teachingStyle} (${TEACHING_STYLE_INSTRUCTIONS[ctx.profile.teachingStyle]})`,
        `蒸馏侧重点: ${ctx.profile.distillFocus}`,
        ctx.profilePath ? `配置文件: ${ctx.profilePath}` : "配置文件: 使用默认配置",
        ctx.memoryMarkdown ? `\n项目记忆:\n${ctx.memoryMarkdown}` : "",
      ]
        .filter(Boolean)
        .join("\n");
      return { text: summary, structured: ctx };
    }

    if (name === "recall_prior_qa") {
      const query = String(args.query || "").trim();
      if (!query) {
        return { text: "query 不能为空。", isError: true };
      }
      const diskCtx = readProjectContextFromDisk(
        this.config.vaultDir,
        projectId,
        this.config.memoryFileName
      );
      const topK = clampMcpInt(args.top_k, diskCtx.profile.recallTopK, 1, 8);
      const queryVec = await this.maybeEmbedQuery(query);
      const vectorModelKey =
        this.config.embeddingProvider && this.config.embeddingModel?.trim()
          ? `${this.config.embeddingProvider.id}::${this.config.embeddingModel}`
          : undefined;
      const rawMasteryFilter = args.mastery ? String(args.mastery).trim() : "all";
      const masteryFilter = (
        VALID_MASTERY.has(rawMasteryFilter as MasteryStatus)
          ? rawMasteryFilter
          : "all"
      ) as MasteryStatus | "all";
      const hits = this.sqliteStore.searchHybrid({
        projectId,
        query,
        queryVector: queryVec,
        vectorModelKey,
        topK,
        minScore: 0.005,
        weakCardBoost: diskCtx.profile.weakCardBoost,
        conceptFilter: args.concept ? String(args.concept) : undefined,
        masteryFilter,
      });

      if (hits.length === 0) {
        return {
          text: `项目「${projectId}」知识库中暂无与 "${query}" 相关的历史蒸馏记录。`,
          structured: { projectId, hits: [] },
        };
      }

      const lines = hits.map((h, i) => {
        const c = h.card;
        const via = h.matchedVia.join("+");
        const hint = h.relationHint ? ` (${h.relationHint})` : "";
        const mis =
          c.misconceptions.length > 0
            ? `\n  易错点: ${c.misconceptions.join("; ")}`
            : "";
        return `[${i + 1}] ${c.cardId} [${c.mastery}] (${via}${hint})\n  问: ${c.coreQuestion}\n  结: ${c.conciseAnswer}\n  概念: ${c.concepts.join(", ")}${mis}`;
      });
      return {
        text: `${TEACHING_STYLE_INSTRUCTIONS[diskCtx.profile.teachingStyle]}\n\n${lines.join("\n\n")}`,
        structured: { projectId, hits },
      };
    }

    if (name === "trace_concept_chain") {
      const target = String(args.query_or_card_id || "").trim();
      const depth = clampMcpInt(args.depth, 2, 1, 3);
      let traceProjectId = projectId;
      if (!explicitProjectId) {
        const directCard = this.sqliteStore.getCard(target);
        if (directCard) {
          traceProjectId = directCard.projectId;
        }
      }
      const chain = this.sqliteStore.traceChain(traceProjectId, target, depth);
      if (chain.rootCards.length === 0) {
        return {
          text: `未找到与 "${target}" 相关的知识节点。`,
          structured: chain,
        };
      }
      const parts: string[] = [
        `核心节点:\n${chain.rootCards.map((c) => `- [${c.cardId}] ${c.coreQuestion} -> ${c.conciseAnswer}`).join("\n")}`,
      ];
      if (chain.prerequisites.length > 0) {
        parts.push(
          `前置基础:\n${chain.prerequisites.map((e) => `- (跳${e.hop} · ${RELATION_LABELS[e.relation]}) [${e.card.cardId}] ${e.card.coreQuestion}`).join("\n")}`
        );
      }
      if (chain.extensions.length > 0) {
        parts.push(
          `后续延伸:\n${chain.extensions.map((e) => `- (跳${e.hop} · ${RELATION_LABELS[e.relation]}) [${e.card.cardId}] ${e.card.coreQuestion}`).join("\n")}`
        );
      }
      if (chain.relatedByConcept.length > 0) {
        parts.push(
          `同概念关联:\n${chain.relatedByConcept.map((c) => `- [${c.cardId}] ${c.coreQuestion}`).join("\n")}`
        );
      }
      return { text: parts.join("\n\n"), structured: chain };
    }

    if (name === "distill_qa") {
      const coreQuestion = String(args.core_question || "").trim();
      const conciseAnswer = String(args.concise_answer || "").trim();
      if (!coreQuestion || !conciseAnswer) {
        return {
          text: "core_question 与 concise_answer 均不能为空。",
          isError: true,
        };
      }

      const threadId = args.thread_id ? String(args.thread_id).trim() : undefined;
      const existingById = args.card_id
        ? this.sqliteStore.getCard(String(args.card_id).trim())
        : null;
      const existingByThread =
        !existingById && threadId
          ? this.sqliteStore.getCardByThreadId(threadId)
          : null;
      const existing = existingById || existingByThread;

      const cardId =
        existing?.cardId ||
        (args.card_id ? String(args.card_id).trim() : "") ||
        (threadId ? deriveCardIdForThread(threadId) : generateCardId());

      const concepts = Array.isArray(args.concepts)
        ? Array.from(new Set(args.concepts.map((c) => String(c).trim()).filter(Boolean)))
        : existing?.concepts ?? [];

      const misconceptions = Array.isArray(args.misconceptions)
        ? args.misconceptions.map((m) => String(m).trim()).filter(Boolean)
        : existing?.misconceptions ?? [];

      const linkMap = new Map<string, KnowledgeCardLink>();
      for (const l of existing?.links ?? []) linkMap.set(l.targetCardId, l);
      if (Array.isArray(args.links)) {
        for (const rawLink of args.links) {
          if (!rawLink || typeof rawLink !== "object") continue;
          const obj = rawLink as {
            targetCardId?: string;
            relation?: CardLinkRelation;
            reason?: string;
          };
          if (!obj.targetCardId || obj.targetCardId === cardId) continue;
          const rel =
            obj.relation && VALID_RELATIONS.has(obj.relation)
              ? obj.relation
              : "extends";
          linkMap.set(obj.targetCardId, {
            targetCardId: obj.targetCardId,
            relation: rel,
            reason: obj.reason?.trim() || undefined,
          });
        }
      }

      const rawMastery = String(
        args.mastery || existing?.mastery || "learning"
      ) as MasteryStatus;
      const mastery = VALID_MASTERY.has(rawMastery) ? rawMastery : "learning";
      const now = new Date().toISOString();

      const card: KnowledgeCard = {
        schema: "blockmind-card/v1",
        cardId,
        projectId: existing?.projectId || projectId,
        threadId: threadId || existing?.threadId,
        sourcePath: args.source_path
          ? String(args.source_path).trim()
          : existing?.sourcePath,
        blockId: args.block_id
          ? String(args.block_id).trim()
          : existing?.blockId,
        headingPath: existing?.headingPath ?? [],
        coreQuestion,
        conciseAnswer,
        concepts,
        misconceptions,
        links: Array.from(linkMap.values()),
        mastery,
        origin: existing?.origin || "mcp",
        distilledMsgCount: existing
          ? existing.distilledMsgCount
          : 2,
        contentHash: "",
        createdAt: existing?.createdAt || now,
        updatedAt: now,
      };
      card.contentHash = computeCardContentHash(card);

      let fileMeta = writeCardToVault(
        this.config.vaultDir,
        this.config.threadFolder,
        card
      );
      if (existing) {
        const existingState = Array.from(
          this.sqliteStore.getFileStateMap().entries()
        ).find(([, st]) => st.cardId === existing.cardId);
        const existingRel = existingState?.[0];
        if (existingRel && existingRel !== fileMeta.filePath) {
          const oldAbs = path.join(this.config.vaultDir, ...existingRel.split("/"));
          try {
            if (fs.existsSync(oldAbs)) fs.unlinkSync(oldAbs);
          } catch {
            // Non-fatal cleanup
          }
        }
      }
      this.sqliteStore.upsertCard(card, fileMeta);
      await this.maybeEmbedCard(card);

      return {
        text: `已保存蒸馏知识卡 ${card.cardId} (${fileMeta.filePath})。`,
        structured: { card, filePath: fileMeta.filePath },
      };
    }

    if (name === "list_knowledge_cards") {
      const mastery = args.mastery
        ? (String(args.mastery) as MasteryStatus | "all")
        : "all";
      const cards = this.sqliteStore.listCards({
        projectId: explicitProjectId,
        mastery,
        concept: args.concept ? String(args.concept) : undefined,
        limit: clampMcpInt(args.limit, 40, 1, 500),
      });
      if (cards.length === 0) {
        return { text: "当前筛选条件下没有知识卡。", structured: { cards: [] } };
      }
      const lines = cards.map(
        (c) =>
          `- [${c.cardId}] (${c.mastery}) ${c.coreQuestion} -> ${c.conciseAnswer.slice(0, 90)}`
      );
      return { text: lines.join("\n"), structured: { cards } };
    }

    if (name === "update_card_mastery") {
      const cardId = String(args.card_id || "").trim();
      const card = this.sqliteStore.getCard(cardId);
      if (!card) {
        return { text: `未找到知识卡: ${cardId}`, isError: true };
      }

      if (args.mastery) {
        const m = String(args.mastery) as MasteryStatus;
        if (VALID_MASTERY.has(m)) card.mastery = m;
      }
      if (typeof args.add_misconception === "string" && args.add_misconception.trim()) {
        const entry = args.add_misconception.trim();
        if (!card.misconceptions.includes(entry)) {
          card.misconceptions.push(entry);
        }
      }
      if (args.add_link && typeof args.add_link === "object") {
        const l = args.add_link as {
          targetCardId?: string;
          relation?: CardLinkRelation;
          reason?: string;
        };
        if (l.targetCardId && l.targetCardId !== card.cardId) {
          const rel =
            l.relation && VALID_RELATIONS.has(l.relation)
              ? l.relation
              : "extends";
          const rest = card.links.filter(
            (x) => x.targetCardId !== l.targetCardId
          );
          rest.push({
            targetCardId: l.targetCardId,
            relation: rel,
            reason: l.reason?.trim() || undefined,
          });
          card.links = rest;
        }
      }

      card.updatedAt = new Date().toISOString();
      card.contentHash = computeCardContentHash(card);
      const fileMeta = writeCardToVault(
        this.config.vaultDir,
        this.config.threadFolder,
        card
      );
      this.sqliteStore.upsertCard(card, fileMeta);
      await this.maybeEmbedCard(card);

      return {
        text: `已更新知识卡 ${card.cardId}（掌握度: ${card.mastery}）。`,
        structured: { card, filePath: fileMeta.filePath },
      };
    }

    return { text: `未知工具: ${name}`, isError: true };
  }
}

function parseCliArgs(argv: string[]): McpServerConfig {
  let vaultDir = process.env.BLOCKMIND_VAULT || process.cwd();
  let dbPath = process.env.BLOCKMIND_DB || "";
  let hasExplicitThreadFolder = Boolean(process.env.BLOCKMIND_THREAD_FOLDER);
  let threadFolder = process.env.BLOCKMIND_THREAD_FOLDER || "_ai_threads";
  let memoryFileName = process.env.BLOCKMIND_MEMORY_FILE || "_ai_memory.md";

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--vault" && argv[i + 1]) {
      vaultDir = argv[++i];
    } else if (arg.startsWith("--vault=")) {
      vaultDir = arg.slice(8);
    } else if (arg === "--db" && argv[i + 1]) {
      dbPath = argv[++i];
    } else if (arg.startsWith("--db=")) {
      dbPath = arg.slice(5);
    } else if (arg === "--thread-folder" && argv[i + 1]) {
      threadFolder = argv[++i];
      hasExplicitThreadFolder = true;
    } else if (arg.startsWith("--thread-folder=")) {
      threadFolder = arg.slice(16);
      hasExplicitThreadFolder = true;
    }
  }

  vaultDir = path.resolve(vaultDir);
  const pluginData = readObsidianPluginData(vaultDir);
  if (!hasExplicitThreadFolder && pluginData.threadFolder) {
    threadFolder = pluginData.threadFolder;
  }
  if (!process.env.BLOCKMIND_MEMORY_FILE && pluginData.memoryFileName) {
    memoryFileName = pluginData.memoryFileName;
  }

  if (!dbPath) {
    dbPath = path.join(
      vaultDir,
      ".obsidian",
      "plugins",
      "obsidian-blockmind",
      "knowledge.sqlite"
    );
  } else {
    dbPath = path.resolve(dbPath);
  }

  let embeddingProvider: ProviderConfig | undefined = pluginData.embeddingProvider;
  let embeddingModel: string | undefined = pluginData.embeddingModel;
  const envEmbModel = process.env.BLOCKMIND_EMBEDDING_MODEL?.trim();
  const envEmbUrl = process.env.BLOCKMIND_EMBEDDING_URL?.trim();
  if (envEmbModel && envEmbUrl) {
    const kind = (process.env.BLOCKMIND_EMBEDDING_KIND?.trim() ||
      "openai-compat") as ProviderKind;
    embeddingModel = envEmbModel;
    embeddingProvider = {
      id: "mcp-env",
      name: "MCP Embedding",
      kind,
      baseUrl: envEmbUrl,
      apiKey: process.env.BLOCKMIND_EMBEDDING_KEY?.trim() || "",
      models: [envEmbModel],
      supportsTools: false,
      supportsPromptCache: false,
    };
  }

  return {
    vaultDir,
    dbPath,
    threadFolder,
    memoryFileName,
    projectScopeMode: pluginData.projectScopeMode,
    customProjectFolders: pluginData.customProjectFolders,
    embeddingProvider,
    embeddingModel,
  };
}

/**
 * Finds the end of a header block (`\r\n\r\n` or `\n\n`) and extracts Content-Length.
 */
export function parseStdioContentLengthHeader(
  asciiHead: string
): { headerBytes: number; contentLength: number } | null {
  const sepIdxCrlf = asciiHead.indexOf("\r\n\r\n");
  const sepIdxLf = asciiHead.indexOf("\n\n");
  let sepIdx = -1;
  let sepLen = 0;
  if (sepIdxCrlf >= 0 && (sepIdxLf < 0 || sepIdxCrlf < sepIdxLf)) {
    sepIdx = sepIdxCrlf;
    sepLen = 4;
  } else if (sepIdxLf >= 0) {
    sepIdx = sepIdxLf;
    sepLen = 2;
  }
  if (sepIdx < 0) return null;

  const headerStr = asciiHead.slice(0, sepIdx);
  const lines = headerStr.split(/\r?\n/);
  let contentLength = -1;
  for (const line of lines) {
    const m = line.match(/^Content-Length:\s*(\d+)\s*$/i);
    if (m) {
      contentLength = Number(m[1]);
    }
  }
  if (!Number.isInteger(contentLength) || contentLength < 0) {
    return null;
  }
  return { headerBytes: sepIdx + sepLen, contentLength };
}

/**
 * Decodes complete MCP JSON-RPC payloads from a streaming Buffer supporting both
 * LSP-style `Content-Length` framing (including split chunks/multi-headers) and NDJSON.
 */
export function extractStdioMessagesFromBuffer(state: {
  buffer: Buffer;
  useContentLength: boolean;
}): string[] {
  const out: string[] = [];
  while (state.buffer.length > 0) {
    const probeLen = Math.min(state.buffer.length, 4096);
    const asciiProbe = state.buffer.subarray(0, probeLen).toString("latin1");

    // Check if buffer begins with Content-Length (or partial Content-Length header prefix)
    const startsLikeHeader =
      /^(?:content-length:|content-type:|[a-z-]+:\s)/i.test(asciiProbe) ||
      (asciiProbe.length < 16 &&
        "content-length:".startsWith(asciiProbe.toLowerCase()));

    if (startsLikeHeader) {
      const parsedHeader = parseStdioContentLengthHeader(asciiProbe);
      if (!parsedHeader) {
        // Incomplete header block: wait for remaining chunks unless header grew huge
        if (state.buffer.length > 8192) {
          state.buffer = state.buffer.subarray(1);
          continue;
        }
        break;
      }
      state.useContentLength = true;
      const totalNeeded = parsedHeader.headerBytes + parsedHeader.contentLength;
      if (state.buffer.length < totalNeeded) {
        break;
      }
      const bodyStr = state.buffer
        .subarray(parsedHeader.headerBytes, totalNeeded)
        .toString("utf8");
      state.buffer = state.buffer.subarray(totalNeeded);
      out.push(bodyStr);
      continue;
    }

    const nlIdx = state.buffer.indexOf(0x0a);
    if (nlIdx < 0) break;
    const line = state.buffer.subarray(0, nlIdx).toString("utf8").trim();
    state.buffer = state.buffer.subarray(nlIdx + 1);
    if (line) out.push(line);
  }
  return out;
}

/**
 * Starts the stdio MCP JSON-RPC loop supporting both newline-delimited JSON
 * and `Content-Length` framing cleanly.
 */
export function startStdioMcpServer(argv = process.argv.slice(2)): void {
  const config = parseCliArgs(argv);
  if (!fs.existsSync(config.vaultDir)) {
    process.stderr.write(
      `[blockmind-mcp] Vault directory does not exist: ${config.vaultDir}\n`
    );
    process.exit(1);
  }
  fs.mkdirSync(path.dirname(config.dbPath), { recursive: true });
  const sqliteStore = new SqliteKnowledgeStore(config.dbPath);
  const handler = new BlockMindMcpHandler(config, sqliteStore);

  const frameState = {
    buffer: Buffer.alloc(0),
    useContentLength: false,
  };

  const sendReply = (msg: Record<string, unknown>) => {
    const json = JSON.stringify(msg);
    if (frameState.useContentLength) {
      const len = Buffer.byteLength(json, "utf8");
      process.stdout.write(`Content-Length: ${len}\r\n\r\n${json}`);
    } else {
      process.stdout.write(`${json}\n`);
    }
  };

  let processingChain = Promise.resolve();
  const enqueueMessage = (rawJson: string) => {
    processingChain = processingChain.then(async () => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawJson);
      } catch (err) {
        sendReply({
          jsonrpc: "2.0",
          id: null,
          error: {
            code: -32700,
            message: `Parse error: ${err instanceof Error ? err.message : String(err)}`,
          },
        });
        return;
      }

      if (
        !parsed ||
        typeof parsed !== "object" ||
        Array.isArray(parsed) ||
        typeof (parsed as { method?: unknown }).method !== "string"
      ) {
        const reqId =
          parsed &&
          typeof parsed === "object" &&
          !Array.isArray(parsed) &&
          "id" in parsed
            ? ((parsed as { id?: string | number | null }).id ?? null)
            : null;
        sendReply({
          jsonrpc: "2.0",
          id: reqId,
          error: { code: -32600, message: "Invalid Request" },
        });
        return;
      }

      const reply = await handler.handleJsonRpc(parsed as JsonRpcRequest);
      if (reply) sendReply(reply);
    });
  };

  let shutDown = false;
  const shutdown = (code = 0) => {
    if (shutDown) return;
    shutDown = true;
    void processingChain.finally(() => {
      try {
        sqliteStore.close();
      } catch {
        // Already closed
      }
      process.exit(code);
    });
  };

  process.stdin.on("data", (chunk: Buffer) => {
    frameState.buffer = Buffer.concat([frameState.buffer, chunk]);
    const messages = extractStdioMessagesFromBuffer(frameState);
    for (const rawMsg of messages) {
      enqueueMessage(rawMsg);
    }
  });

  process.stdin.on("end", () => shutdown(0));
  process.on("SIGINT", () => shutdown(0));
  process.on("SIGTERM", () => shutdown(0));
}

function isDirectCliExecution(): boolean {
  try {
    if (!process.argv[1]) return false;
    const scriptPath = fs.realpathSync(process.argv[1]);
    const selfPath = fs.realpathSync(fileURLToPath(import.meta.url));
    return path.resolve(scriptPath) === path.resolve(selfPath);
  } catch {
    return false;
  }
}

if (isDirectCliExecution()) {
  startStdioMcpServer();
}

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { computeCardContentHash } from "../knowledge/cardFormat";
import {
  QueryEmbeddingCache,
  fetchEmbeddingVector,
} from "../knowledge/embeddingClient";
import { RELATION_LABELS } from "../knowledge/hybridRetriever";
import {
  DOMAIN_PRESETS,
  TEACHING_STYLE_INSTRUCTIONS,
  TEACHING_STYLE_LABELS,
  formatCardTemplateGuidance,
  mergeLearningProfile,
} from "../knowledge/profileSchema";
import type {
  CardLinkRelation,
  CardTemplateConfig,
  DomainPresetId,
  KnowledgeCard,
  KnowledgeCardLink,
  MasteryStatus,
  ProjectLearningProfile,
  ProjectScopeMode,
  ProviderConfig,
  ProviderKind,
  StorageScopeMode,
  TeachingStylePreset,
} from "../types/models";
import { deriveCardIdForThread, generateCardId } from "../utils/id";
import { normalizeVaultPath } from "../utils/paths";
import {
  ResolvedWorkspaceScope,
  StoreRegistry,
  expandHomePath,
  getBlockMindHome,
  loadGlobalConfig,
  readObsidianPluginData,
  resolveDbPathForVault,
  resolveWorkspaceScope,
  saveGlobalConfig,
} from "./scopeResolver";
import { SqliteKnowledgeStore } from "./sqliteStore";
import {
  deleteCardFromVault,
  readProjectContextFromDisk,
  readRawProfileFromDisk,
  syncFromVault,
  writeCardToVault,
  writeProjectProfileToDisk,
} from "./vaultSync";
import {
  WORKBENCH_MIME_TYPE,
  WORKBENCH_RESOURCE_URI,
  loadWorkbenchHtml,
} from "./workbenchAsset";

export interface McpServerConfig {
  vaultDir: string;
  dbPath: string;
  threadFolder: string;
  memoryFileName: string;
  projectScopeMode?: ProjectScopeMode;
  customProjectFolders?: string[];
  embeddingProvider?: ProviderConfig;
  embeddingModel?: string;
  /** When true, resolves global vs workspace-local storage dynamically per call */
  dynamicScope?: boolean;
  /** Optional override for ~/.blockmind config root (primarily for tests) */
  homeDir?: string;
  /** Optional explicit path to workbench.html */
  appHtmlPath?: string;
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

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface McpToolDescriptor {
  name: string;
  title?: string;
  description: string;
  inputSchema: Record<string, unknown>;
  _meta?: Record<string, unknown>;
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

const VALID_PRESETS = new Set<DomainPresetId>([
  "general",
  "codebase",
  "paper",
  "defense",
  "feynman",
  "custom",
]);

const VALID_STYLES = new Set<TeachingStylePreset>([
  "bridge-first",
  "feynman",
  "deep-derivation",
  "defense-drill",
  "socratic",
]);

const WORKSPACE_PATH_PROP = {
  type: "string",
  description:
    "可选：当前工作区绝对路径。用于自动推导 project_id、读取项目 .blockmind.json，以及在存在 _ai_threads 或 storage=local 时自动切换本地存储。",
};

export const MCP_TOOL_DEFINITIONS: McpToolDescriptor[] = [
  {
    name: "recall_prior_qa",
    description:
      "在已蒸馏知识库中进行混合检索（SQLite FTS5 + 概念依赖图谱 + 可选向量 RRF），召回历史核心问题、结论与易错点，用于以旧带新。",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "当前新问题或概念关键字" },
        project_id: {
          type: "string",
          description: "项目 ID（传 '*' 表示跨全部项目召回）",
        },
        workspace_path: WORKSPACE_PATH_PROP,
        cross_project: {
          type: "boolean",
          description: "是否开启跨项目全局召回（默认 false）",
        },
        top_k: { type: "number", description: "返回条数，默认读取项目配置" },
        concept: { type: "string", description: "按概念名过滤" },
        mastery: {
          type: "string",
          enum: ["all", "unassessed", "learning", "shaky", "mastered"],
        },
      },
      required: ["query"],
    },
  },
  {
    name: "trace_concept_chain",
    description:
      "追踪某个概念或知识卡 ID 的前置依赖、后续延伸与同概念关联链，用于复习和查漏补缺。",
    inputSchema: {
      type: "object",
      properties: {
        query_or_card_id: { type: "string", description: "概念关键字或 card_id" },
        project_id: { type: "string", description: "项目 ID（可选）" },
        workspace_path: WORKSPACE_PATH_PROP,
        depth: { type: "number", description: "追踪跳数（1-3，默认 2）" },
      },
      required: ["query_or_card_id"],
    },
  },
  {
    name: "distill_qa",
    description:
      "将一次有价值的学习问答蒸馏沉淀为 blockmind-card/v1 Markdown 知识卡并写入 SQLite，自动支持自定义扩展小节模板。",
    inputSchema: {
      type: "object",
      properties: {
        core_question: { type: "string", description: "提炼后的核心问题" },
        concise_answer: { type: "string", description: "精炼结论与关键机理" },
        concepts: {
          type: "array",
          items: { type: "string" },
          description: "2-6 个核心概念/符号名",
        },
        misconceptions: {
          type: "array",
          items: { type: "string" },
          description: "常见误区或易错边界",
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
          description: "与已有知识卡的有向概念关联",
        },
        custom_sections: {
          type: "string",
          description:
            "可选：按项目 cardTemplate 填写的额外 Markdown 小节正文（如 ## 核心调用链与边界）",
        },
        project_id: { type: "string" },
        workspace_path: WORKSPACE_PATH_PROP,
        card_id: { type: "string", description: "更新已有卡片时传入" },
        thread_id: { type: "string" },
        source_path: { type: "string" },
        block_id: { type: "string" },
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
    description: "按项目、掌握度或概念列出知识卡，便于抽查复习与盲区梳理。",
    inputSchema: {
      type: "object",
      properties: {
        project_id: { type: "string" },
        workspace_path: WORKSPACE_PATH_PROP,
        mastery: {
          type: "string",
          enum: ["all", "unassessed", "learning", "shaky", "mastered"],
        },
        concept: { type: "string" },
        limit: { type: "number" },
      },
    },
  },
  {
    name: "update_card_mastery",
    description: "更新知识卡掌握度，并可追加新发现的易错点或概念链接。",
    inputSchema: {
      type: "object",
      properties: {
        card_id: { type: "string" },
        workspace_path: WORKSPACE_PATH_PROP,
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
      "读取当前工作区/项目的两级学习配置（内置场景预设 + 全局默认 + 项目 .blockmind.json）、卡片模板规范、存储作用域与 _ai_memory.md。",
    inputSchema: {
      type: "object",
      properties: {
        project_id: { type: "string" },
        workspace_path: WORKSPACE_PATH_PROP,
      },
    },
  },
  {
    name: "sync_vault",
    description: "将磁盘 Markdown 知识卡与本地 SQLite 索引执行增量或全量同步。",
    inputSchema: {
      type: "object",
      properties: {
        project_id: { type: "string" },
        workspace_path: WORKSPACE_PATH_PROP,
        force: { type: "boolean" },
      },
    },
  },
  {
    name: "configure_learning_profile",
    description:
      "定制并保存个人全局配置（~/.blockmind/config.json）或项目配置（.blockmind.json），支持切换场景预设、教学风格、自定义卡片模板、绑定 Obsidian Vault 路径与切换本地/全局存储。",
    inputSchema: {
      type: "object",
      properties: {
        scope: {
          type: "string",
          enum: ["global", "project"],
          description: "写入全局默认还是当前项目 .blockmind.json（默认 project）",
        },
        workspace_path: WORKSPACE_PATH_PROP,
        preset: {
          type: "string",
          enum: ["general", "codebase", "paper", "defense", "feynman", "custom"],
        },
        teaching_style: {
          type: "string",
          enum: [
            "bridge-first",
            "feynman",
            "deep-derivation",
            "defense-drill",
            "socratic",
          ],
        },
        distill_focus: { type: "string" },
        custom_bridge_instruction: { type: "string" },
        recall_top_k: { type: "number" },
        weak_card_boost: { type: "number" },
        enable_auto_distill: { type: "boolean" },
        auto_bridge: { type: "boolean" },
        auto_suggest_distill: { type: "boolean" },
        storage: { type: "string", enum: ["global", "local"] },
        project_id: { type: "string" },
        vault_path: {
          type: "string",
          description: "仅 scope=global 时生效：绑定全局知识库路径或已有 Obsidian Vault 路径",
        },
        card_template: {
          type: "object",
          description: "自定义知识卡扩展小节与蒸馏指令",
          properties: {
            customDistillPrompt: { type: "string" },
            defaultTags: { type: "array", items: { type: "string" } },
            extraSections: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  heading: { type: "string" },
                  prompt: { type: "string" },
                  required: { type: "boolean" },
                },
                required: ["heading"],
              },
            },
          },
        },
      },
    },
  },
  {
    name: "open_workbench",
    title: "BlockMind",
    description:
      "打开 BlockMind 轻量三合一学习工作台（知识卡与掌握度管理、概念依赖图谱、可视化学习配置与模板编辑器）。",
    inputSchema: {
      type: "object",
      properties: {
        workspace_path: WORKSPACE_PATH_PROP,
        project_id: { type: "string" },
        tab: {
          type: "string",
          enum: ["cards", "graph", "config"],
          description: "初始打开的标签页，默认 cards",
        },
        card_id: { type: "string", description: "可选：直接聚焦指定卡片" },
      },
    },
    _meta: {
      ui: { resourceUri: WORKBENCH_RESOURCE_URI },
      "com.google.antigravity/ui": {
        entrypoints: [
          { type: "aux_pane", title: "BlockMind" },
          { type: "global", title: "BlockMind" },
        ],
      },
    },
  },
  // App-only tools (hidden from LLM; zero model prompt token overhead)
  {
    name: "app_workbench_state",
    description: "Fetch workbench state for the BlockMind MCP App UI.",
    inputSchema: {
      type: "object",
      properties: {
        workspace_path: { type: "string" },
        project_id: { type: "string" },
        mastery: { type: "string" },
        query: { type: "string" },
      },
    },
    _meta: { ui: { visibility: ["app"] } },
  },
  {
    name: "app_get_card",
    description: "Fetch detailed card info and neighbors for the MCP App UI.",
    inputSchema: {
      type: "object",
      properties: {
        card_id: { type: "string" },
        workspace_path: { type: "string" },
      },
      required: ["card_id"],
    },
    _meta: { ui: { visibility: ["app"] } },
  },
  {
    name: "app_mutate_card",
    description: "Update mastery, edit fields, or delete a card from the MCP App UI.",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["update", "delete"] },
        card_id: { type: "string" },
        workspace_path: { type: "string" },
        mastery: { type: "string" },
        core_question: { type: "string" },
        concise_answer: { type: "string" },
        concepts: { type: "array", items: { type: "string" } },
        misconceptions: { type: "array", items: { type: "string" } },
        custom_sections: { type: "string" },
      },
      required: ["action", "card_id"],
    },
    _meta: { ui: { visibility: ["app"] } },
  },
  {
    name: "app_save_config",
    description: "Save global or project learning profile from the MCP App UI.",
    inputSchema: {
      type: "object",
      properties: {
        scope: { type: "string", enum: ["global", "project"] },
        workspace_path: { type: "string" },
        vault_path: { type: "string" },
        default_storage_mode: { type: "string", enum: ["global", "local"] },
        profile: { type: "object" },
      },
      required: ["scope"],
    },
    _meta: { ui: { visibility: ["app"] } },
  },
];

/**
 * Pure request handler for BlockMind MCP (testable without spawning stdio subprocesses).
 */
export class BlockMindMcpHandler {
  private syncedOnce = false;
  private queryEmbeddingCache = new QueryEmbeddingCache(32);
  private registry = new StoreRegistry();

  constructor(
    private config: McpServerConfig,
    private sqliteStore: SqliteKnowledgeStore
  ) {
    this.registry.registerExisting(
      config.dbPath,
      config.vaultDir,
      config.threadFolder,
      sqliteStore
    );
  }

  close(): void {
    this.registry.closeAll();
  }

  private ensureFixedSynced(force = false): void {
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

  private resolveCallContext(args: Record<string, unknown>): {
    scope: ResolvedWorkspaceScope;
    store: SqliteKnowledgeStore;
    explicitProjectId?: string;
  } {
    const explicitProjectId =
      typeof args.project_id === "string" && args.project_id.trim()
        ? args.project_id.trim()
        : undefined;
    const workspacePath =
      typeof args.workspace_path === "string" && args.workspace_path.trim()
        ? args.workspace_path.trim()
        : undefined;

    if (!this.config.dynamicScope) {
      const derivedPid =
        explicitProjectId ||
        deriveProjectIdFromConfig(
          typeof args.source_path === "string" ? args.source_path : undefined,
          this.config
        ) ||
        "vault";
      const diskCtx = readProjectContextFromDisk(
        this.config.vaultDir,
        derivedPid,
        this.config.memoryFileName
      );
      const scope: ResolvedWorkspaceScope = {
        mode: "fixed",
        vaultDir: this.config.vaultDir,
        dbPath: this.config.dbPath,
        threadFolder: this.config.threadFolder,
        memoryFileName: this.config.memoryFileName,
        projectId: derivedPid,
        workspaceDir: workspacePath
          ? path.resolve(expandHomePath(workspacePath))
          : undefined,
        profile: diskCtx.profile,
        globalProfile: {},
        projectProfile: diskCtx.rawProjectProfile,
        projectProfilePath: diskCtx.profilePath,
        memoryMarkdown: diskCtx.memoryMarkdown,
        isObsidianVault: fs.existsSync(path.join(this.config.vaultDir, ".obsidian")),
        projectScopeMode: this.config.projectScopeMode,
        customProjectFolders: this.config.customProjectFolders,
      };
      this.ensureFixedSynced(false);
      return { scope, store: this.sqliteStore, explicitProjectId };
    }

    const scope = resolveWorkspaceScope({
      workspacePath,
      explicitProjectId,
      homeDir: this.config.homeDir,
    });
    const { store } = this.registry.getStore(scope, { incrementalSync: true });
    return { scope, store, explicitProjectId };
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

  private async maybeEmbedCard(
    store: SqliteKnowledgeStore,
    card: KnowledgeCard
  ): Promise<void> {
    if (
      !this.config.embeddingProvider ||
      !this.config.embeddingModel?.trim()
    ) {
      return;
    }
    const modelKey = `${this.config.embeddingProvider.id}::${this.config.embeddingModel}`;
    const existing = store.getEmbedding(card.cardId);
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
      store.upsertEmbedding(card.cardId, modelKey, card.contentHash, vec);
    }
  }

  private buildWorkbenchState(args: Record<string, unknown>) {
    const { scope, store, explicitProjectId } = this.resolveCallContext(args);
    const activeProjectFilter =
      explicitProjectId === "*"
        ? undefined
        : explicitProjectId ||
          (scope.workspaceDir ? scope.projectId : undefined);
    const rawMastery =
      typeof args.mastery === "string" && args.mastery.trim()
        ? args.mastery.trim()
        : "all";
    const masteryFilter = (
      VALID_MASTERY.has(rawMastery as MasteryStatus) ? rawMastery : "all"
    ) as MasteryStatus | "all";
    const query = typeof args.query === "string" ? args.query.trim() : "";

    const allInScope = store.listCards({
      projectId: activeProjectFilter,
      limit: 500,
    });
    const masteryCounts: Record<MasteryStatus, number> = {
      shaky: 0,
      learning: 0,
      unassessed: 0,
      mastered: 0,
    };
    for (const c of allInScope) {
      masteryCounts[c.mastery] = (masteryCounts[c.mastery] || 0) + 1;
    }

    let cards =
      masteryFilter === "all"
        ? allInScope.slice(0, 120)
        : allInScope.filter((c) => c.mastery === masteryFilter).slice(0, 120);
    if (query) {
      const qLower = query.toLowerCase();
      cards = cards.filter(
        (c) =>
          c.coreQuestion.toLowerCase().includes(qLower) ||
          c.conciseAnswer.toLowerCase().includes(qLower) ||
          c.concepts.some((con) => con.toLowerCase().includes(qLower)) ||
          c.misconceptions.some((m) => m.toLowerCase().includes(qLower)) ||
          (c.customSections || "").toLowerCase().includes(qLower) ||
          c.cardId.toLowerCase().includes(qLower)
      );
    }

    const projects = store.listProjects();
    const stats = store.getStats(activeProjectFilter);
    const graph = store.getGraphData(activeProjectFilter, 80);
    const globalCfg = loadGlobalConfig(this.config.homeDir);

    return {
      scope: {
        mode: scope.mode,
        vaultDir: scope.vaultDir,
        dbPath: scope.dbPath,
        projectId: activeProjectFilter || "*",
        workspaceProjectId: scope.workspaceDir ? scope.projectId : null,
        workspaceDir: scope.workspaceDir || null,
        isObsidianVault: scope.isObsidianVault,
      },
      stats,
      masteryCounts,
      projects,
      cards: cards.map((c) => ({
        cardId: c.cardId,
        projectId: c.projectId,
        coreQuestion: c.coreQuestion,
        conciseAnswer: c.conciseAnswer,
        concepts: c.concepts,
        misconceptions: c.misconceptions,
        links: c.links,
        mastery: c.mastery,
        customSections: c.customSections || "",
        sourcePath: c.sourcePath || "",
        updatedAt: c.updatedAt,
      })),
      graph,
      config: {
        homeDir: getBlockMindHome(this.config.homeDir),
        vaultPath: globalCfg.vaultPath,
        defaultStorageMode: globalCfg.defaultStorageMode,
        globalProfile: globalCfg.globalProfile,
        projectProfile: scope.projectProfile,
        effectiveProfile: scope.profile,
        projectProfilePath: scope.projectProfilePath,
      },
      presets: Object.values(DOMAIN_PRESETS).map((p) => ({
        id: p.id,
        label: p.label,
        description: p.description,
        profile: p.profile,
      })),
      teachingStyles: TEACHING_STYLE_LABELS,
    };
  }

  async handleJsonRpc(
    req: JsonRpcRequest
  ): Promise<Record<string, unknown> | null> {
    const { id, method, params } = req;

    if (
      method === "notifications/initialized" ||
      method === "notifications/cancelled"
    ) {
      return null;
    }

    if (id === undefined) {
      return null;
    }

    try {
      if (method === "initialize") {
        if (!this.config.dynamicScope) {
          this.ensureFixedSynced();
        }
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
            capabilities: { tools: {}, resources: {} },
            serverInfo: {
              name: "blockmind-mcp",
              version: "0.3.0",
            },
          },
        };
      }

      if (method === "ping") {
        return { jsonrpc: "2.0", id, result: {} };
      }

      if (method === "resources/list") {
        return {
          jsonrpc: "2.0",
          id,
          result: {
            resources: [
              {
                uri: WORKBENCH_RESOURCE_URI,
                name: "BlockMind Workbench",
                description:
                  "Lightweight 3-in-1 workbench for knowledge cards, concept dependency graph, and learning profile customization.",
                mimeType: WORKBENCH_MIME_TYPE,
                _meta: {
                  ui: { prefersBorder: false },
                },
              },
            ],
          },
        };
      }

      if (method === "resources/read") {
        const uri = String(params?.uri || "");
        if (uri !== WORKBENCH_RESOURCE_URI) {
          return {
            jsonrpc: "2.0",
            id,
            error: { code: -32602, message: `Unknown resource URI: ${uri}` },
          };
        }
        const html = loadWorkbenchHtml(this.config.appHtmlPath);
        return {
          jsonrpc: "2.0",
          id,
          result: {
            contents: [
              {
                uri: WORKBENCH_RESOURCE_URI,
                mimeType: WORKBENCH_MIME_TYPE,
                text: html,
                _meta: {
                  ui: { prefersBorder: false },
                },
              },
            ],
          },
        };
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
    if (name === "sync_vault") {
      const explicitProjectId =
        typeof args.project_id === "string" && args.project_id.trim()
          ? args.project_id.trim()
          : undefined;
      const workspacePath =
        typeof args.workspace_path === "string" && args.workspace_path.trim()
          ? args.workspace_path.trim()
          : undefined;

      if (!this.config.dynamicScope) {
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

      const scope = resolveWorkspaceScope({
        workspacePath,
        explicitProjectId,
        homeDir: this.config.homeDir,
      });
      const { store, syncStats } = this.registry.getStore(scope, {
        forceSync: true,
      });
      const stats = syncStats ?? { scanned: 0, upserted: 0, removed: 0 };
      const dbStats = store.getStats(explicitProjectId);
      return {
        text: `同步完成（${scope.mode} · ${scope.vaultDir}）：扫描 ${stats.scanned} 个卡片，更新 ${stats.upserted}，清理 ${stats.removed}；当前库共 ${dbStats.total} 张卡（待巩固 ${dbStats.weak}）。`,
        structured: { scope: scope.mode, vaultDir: scope.vaultDir, sync: stats, db: dbStats },
      };
    }

    if (name === "open_workbench") {
      const state = this.buildWorkbenchState(args);
      const tab =
        args.tab === "graph" || args.tab === "config" ? args.tab : "cards";
      const focusCardId =
        typeof args.card_id === "string" && args.card_id.trim()
          ? args.card_id.trim()
          : undefined;
      const summary = [
        `BlockMind 工作台已就绪（模式: ${state.scope.mode}，知识库: ${state.scope.vaultDir}）。`,
        `当前视图范围共 ${state.stats.total} 张知识卡（待巩固 ${state.stats.weak}，项目数 ${state.projects.length}）。`,
        `生效教学预设: ${state.config.effectiveProfile.preset || "general"} / ${state.config.effectiveProfile.teachingStyle}。`,
      ].join("\n");
      return {
        text: summary,
        structured: {
          initialTab: tab,
          focusCardId: focusCardId || null,
          ...state,
        },
      };
    }

    if (name === "app_workbench_state") {
      const state = this.buildWorkbenchState(args);
      return {
        text: `Loaded ${state.cards.length} cards across ${state.projects.length} projects.`,
        structured: state,
      };
    }

    if (name === "app_get_card") {
      const { scope, store } = this.resolveCallContext(args);
      const cardId = String(args.card_id || "").trim();
      const card = store.getCard(cardId);
      if (!card) {
        return { text: `未找到知识卡: ${cardId}`, isError: true };
      }
      const chain = store.traceChain(card.projectId, card.cardId, 1);
      return {
        text: `${card.cardId}: ${card.coreQuestion}`,
        structured: {
          card,
          chain,
          scope: { mode: scope.mode, vaultDir: scope.vaultDir },
        },
      };
    }

    if (name === "app_mutate_card") {
      const { scope, store } = this.resolveCallContext(args);
      const action = String(args.action || "");
      const cardId = String(args.card_id || "").trim();
      const card = store.getCard(cardId);
      if (!card) {
        return { text: `未找到知识卡: ${cardId}`, isError: true };
      }

      if (action === "delete") {
        deleteCardFromVault(scope.vaultDir, scope.threadFolder, card);
        store.deleteCard(card.cardId);
        return {
          text: `已删除知识卡 ${card.cardId}`,
          structured: { deleted: true, cardId: card.cardId },
        };
      }

      if (action === "update") {
        if (args.mastery && VALID_MASTERY.has(String(args.mastery) as MasteryStatus)) {
          card.mastery = String(args.mastery) as MasteryStatus;
        }
        if (typeof args.core_question === "string" && args.core_question.trim()) {
          card.coreQuestion = args.core_question.trim();
        }
        if (typeof args.concise_answer === "string" && args.concise_answer.trim()) {
          card.conciseAnswer = args.concise_answer.trim();
        }
        if (Array.isArray(args.concepts)) {
          card.concepts = Array.from(
            new Set(args.concepts.map((c) => String(c).trim()).filter(Boolean))
          );
        }
        if (Array.isArray(args.misconceptions)) {
          card.misconceptions = args.misconceptions
            .map((m) => String(m).trim())
            .filter(Boolean);
        }
        if (typeof args.custom_sections === "string") {
          card.customSections = args.custom_sections.trim() || undefined;
        }
        card.updatedAt = new Date().toISOString();
        card.contentHash = computeCardContentHash(card);
        const fileMeta = writeCardToVault(scope.vaultDir, scope.threadFolder, card);
        store.upsertCard(card, fileMeta);
        await this.maybeEmbedCard(store, card);
        return {
          text: `已更新知识卡 ${card.cardId}`,
          structured: { card, filePath: fileMeta.filePath },
        };
      }

      return { text: `未知操作: ${action}`, isError: true };
    }

    if (name === "app_save_config") {
      const scopeKind = args.scope === "project" ? "project" : "global";
      const workspacePath =
        typeof args.workspace_path === "string" && args.workspace_path.trim()
          ? path.resolve(expandHomePath(args.workspace_path.trim()))
          : undefined;
      const rawProfile =
        args.profile && typeof args.profile === "object"
          ? (args.profile as Partial<ProjectLearningProfile>)
          : undefined;

      if (scopeKind === "global") {
        if (typeof args.vault_path === "string" && args.vault_path.trim()) {
          const resolvedVault = path.resolve(expandHomePath(args.vault_path.trim()));
          const parentDir = path.dirname(resolvedVault);
          if (!fs.existsSync(resolvedVault) && !fs.existsSync(parentDir)) {
            return {
              text: `知识库路径的父目录不存在，请检查路径是否正确: ${resolvedVault}`,
              isError: true,
            };
          }
          fs.mkdirSync(resolvedVault, { recursive: true });
        }
        const nextGlobal = saveGlobalConfig(
          {
            ...(typeof args.vault_path === "string" && args.vault_path.trim()
              ? { vaultPath: args.vault_path.trim() }
              : {}),
            ...(args.default_storage_mode === "local" ||
            args.default_storage_mode === "global"
              ? { defaultStorageMode: args.default_storage_mode }
              : {}),
            ...(rawProfile
              ? { globalProfile: rawProfile, replaceGlobalProfile: true }
              : {}),
          },
          this.config.homeDir
        );
        return {
          text: `已保存全局学习配置（知识库: ${nextGlobal.vaultPath}）。`,
          structured: { scope: "global", config: nextGlobal },
        };
      }

      const targetDir = workspacePath || this.config.vaultDir;
      if (workspacePath && !fs.existsSync(workspacePath)) {
        return {
          text: `目标项目目录不存在，请检查路径: ${workspacePath}`,
          isError: true,
        };
      }
      const nextOverride: Partial<ProjectLearningProfile> = rawProfile
        ? { ...rawProfile }
        : readRawProfileFromDisk(targetDir) || {};
      const writtenPath = writeProjectProfileToDisk(targetDir, nextOverride);
      return {
        text: `已保存项目学习配置至 ${writtenPath}。`,
        structured: { scope: "project", profilePath: writtenPath, profile: nextOverride },
      };
    }

    if (name === "configure_learning_profile") {
      const scopeKind = args.scope === "global" ? "global" : "project";
      const workspacePath =
        typeof args.workspace_path === "string" && args.workspace_path.trim()
          ? path.resolve(expandHomePath(args.workspace_path.trim()))
          : undefined;

      const patch: Partial<ProjectLearningProfile> = {};
      const clearedKeys = new Set<string>();
      if (args.preset && VALID_PRESETS.has(String(args.preset) as DomainPresetId)) {
        patch.preset = String(args.preset) as DomainPresetId;
      }
      if (
        args.teaching_style &&
        VALID_STYLES.has(String(args.teaching_style) as TeachingStylePreset)
      ) {
        patch.teachingStyle = String(args.teaching_style) as TeachingStylePreset;
      }
      if (typeof args.distill_focus === "string" && args.distill_focus.trim()) {
        patch.distillFocus = args.distill_focus.trim();
      }
      if (typeof args.custom_bridge_instruction === "string") {
        const trimmed = args.custom_bridge_instruction.trim();
        if (trimmed) {
          patch.customBridgeInstruction = trimmed;
        } else {
          patch.customBridgeInstruction = undefined;
          clearedKeys.add("customBridgeInstruction");
        }
      }
      if (args.recall_top_k !== undefined) {
        patch.recallTopK = clampMcpInt(args.recall_top_k, 4, 1, 8);
      }
      if (args.weak_card_boost !== undefined) {
        const n = Number(args.weak_card_boost);
        if (Number.isFinite(n)) {
          patch.weakCardBoost = Math.min(2.5, Math.max(1.0, n));
        }
      }
      if (typeof args.enable_auto_distill === "boolean") {
        patch.enableAutoDistill = args.enable_auto_distill;
      }
      if (typeof args.auto_bridge === "boolean") {
        patch.autoBridge = args.auto_bridge;
      }
      if (typeof args.auto_suggest_distill === "boolean") {
        patch.autoSuggestDistill = args.auto_suggest_distill;
      }
      if (args.storage === "global" || args.storage === "local") {
        patch.storage = args.storage as StorageScopeMode;
      }
      if (typeof args.project_id === "string") {
        const trimmed = args.project_id.trim();
        if (trimmed) {
          patch.projectId = trimmed;
        } else {
          patch.projectId = undefined;
          clearedKeys.add("projectId");
        }
      }
      if (args.card_template && typeof args.card_template === "object") {
        patch.cardTemplate = args.card_template as CardTemplateConfig;
      }

      if (scopeKind === "global") {
        if (typeof args.vault_path === "string" && args.vault_path.trim()) {
          const resolvedVault = path.resolve(expandHomePath(args.vault_path.trim()));
          const parentDir = path.dirname(resolvedVault);
          if (!fs.existsSync(resolvedVault) && !fs.existsSync(parentDir)) {
            return {
              text: `知识库路径的父目录不存在，请检查路径: ${resolvedVault}`,
              isError: true,
            };
          }
          fs.mkdirSync(resolvedVault, { recursive: true });
        }
        const currentGlobal = loadGlobalConfig(this.config.homeDir).globalProfile;
        const mergedGlobal: Record<string, unknown> = {
          ...currentGlobal,
          ...patch,
        };
        for (const k of clearedKeys) delete mergedGlobal[k];
        const updated = saveGlobalConfig(
          {
            ...(typeof args.vault_path === "string" && args.vault_path.trim()
              ? { vaultPath: args.vault_path.trim() }
              : {}),
            ...(patch.storage ? { defaultStorageMode: patch.storage } : {}),
            ...(Object.keys(patch).length > 0 || clearedKeys.size > 0
              ? {
                  globalProfile: mergedGlobal as Partial<ProjectLearningProfile>,
                  replaceGlobalProfile: true,
                }
              : {}),
          },
          this.config.homeDir
        );
        const effective = resolveWorkspaceScope({
          workspacePath,
          homeDir: this.config.homeDir,
          globalConfig: updated,
        });
        return {
          text: `已更新全局学习配置（预设: ${effective.profile.preset || "general"}，风格: ${effective.profile.teachingStyle}，知识库: ${updated.vaultPath}）。`,
          structured: { scope: "global", globalConfig: updated, effectiveProfile: effective.profile },
        };
      }

      const targetDir = workspacePath || this.config.vaultDir;
      const existing = readRawProfileFromDisk(targetDir) || {};
      const nextProjectProfile: Record<string, unknown> = { ...existing, ...patch };
      for (const k of clearedKeys) delete nextProjectProfile[k];
      const profilePath = writeProjectProfileToDisk(
        targetDir,
        nextProjectProfile as Partial<ProjectLearningProfile>
      );
      const effective = this.config.dynamicScope
        ? resolveWorkspaceScope({ workspacePath: targetDir, homeDir: this.config.homeDir }).profile
        : mergeLearningProfile(
            readProjectContextFromDisk(this.config.vaultDir, "vault", this.config.memoryFileName).profile,
            nextProjectProfile as Partial<ProjectLearningProfile>
          );
      return {
        text: `已更新项目配置 ${profilePath}（预设: ${effective.preset || "general"}，风格: ${effective.teachingStyle}，存储: ${(nextProjectProfile.storage as string) || "global"}）。`,
        structured: {
          scope: "project",
          profilePath,
          projectProfile: nextProjectProfile,
          effectiveProfile: effective,
        },
      };
    }

    const { scope, store, explicitProjectId } = this.resolveCallContext(args);
    const projectId = scope.projectId;

    if (name === "get_project_profile") {
      const templateGuide = formatCardTemplateGuidance(scope.profile.cardTemplate);
      const summary = [
        `项目: ${projectId}（存储模式: ${scope.mode} · 知识库: ${scope.vaultDir}）`,
        `场景预设: ${scope.profile.preset || "general"}`,
        `教学风格: ${scope.profile.teachingStyle} (${TEACHING_STYLE_INSTRUCTIONS[scope.profile.teachingStyle]})`,
        scope.profile.customBridgeInstruction
          ? `补充衔接指令: ${scope.profile.customBridgeInstruction}`
          : "",
        `蒸馏侧重点: ${scope.profile.distillFocus}`,
        templateGuide,
        scope.projectProfilePath
          ? `项目配置文件: ${scope.projectProfilePath}`
          : "项目配置文件: 沿用全局默认配置",
        scope.memoryMarkdown ? `\n项目记忆:\n${scope.memoryMarkdown}` : "",
      ]
        .filter(Boolean)
        .join("\n");
      return {
        text: summary,
        structured: {
          projectId,
          storageMode: scope.mode,
          vaultDir: scope.vaultDir,
          profile: scope.profile,
          profilePath: scope.projectProfilePath,
          memoryMarkdown: scope.memoryMarkdown,
        },
      };
    }

    if (name === "recall_prior_qa") {
      const query = String(args.query || "").trim();
      if (!query) {
        return { text: "query 不能为空。", isError: true };
      }
      const explicitCross = args.cross_project;
      let crossProject =
        explicitCross === true || explicitProjectId === "*";
      let searchProjectId = crossProject ? "*" : projectId;
      const topK = clampMcpInt(args.top_k, scope.profile.recallTopK, 1, 8);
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
      let hits = store.searchHybrid({
        projectId: searchProjectId,
        query,
        queryVector: queryVec,
        vectorModelKey,
        topK,
        minScore: 0.005,
        weakCardBoost: scope.profile.weakCardBoost,
        conceptFilter: args.concept ? String(args.concept) : undefined,
        masteryFilter,
      });

      let usedCrossFallback = false;
      if (
        hits.length === 0 &&
        !crossProject &&
        explicitCross !== false &&
        scope.mode === "global"
      ) {
        const fallbackHits = store.searchHybrid({
          projectId: "*",
          query,
          queryVector: queryVec,
          vectorModelKey,
          topK,
          minScore: 0.005,
          weakCardBoost: scope.profile.weakCardBoost,
          conceptFilter: args.concept ? String(args.concept) : undefined,
          masteryFilter,
        });
        if (fallbackHits.length > 0) {
          hits = fallbackHits;
          crossProject = true;
          usedCrossFallback = true;
          searchProjectId = "*";
        }
      }

      if (hits.length === 0) {
        const label = crossProject ? "全局知识库" : `项目「${projectId}」知识库`;
        return {
          text: `${label}中暂无与 "${query}" 相关的历史蒸馏记录。`,
          structured: { projectId: searchProjectId, hits: [], crossProjectFallback: false },
        };
      }

      const lines = hits.map((h, i) => {
        const c = h.card;
        const via = h.matchedVia.join("+");
        const hint = h.relationHint ? ` (${h.relationHint})` : "";
        const projTag = crossProject ? ` {${c.projectId}}` : "";
        const mis =
          c.misconceptions.length > 0
            ? `\n  易错点: ${c.misconceptions.join("; ")}`
            : "";
        return `[${i + 1}] ${c.cardId}${projTag} [${c.mastery}] (${via}${hint})\n  问: ${c.coreQuestion}\n  结: ${c.conciseAnswer}\n  概念: ${c.concepts.join(", ")}${mis}`;
      });
      const bridgeExtra = scope.profile.customBridgeInstruction
        ? `\n${scope.profile.customBridgeInstruction}`
        : "";
      const fallbackNote = usedCrossFallback
        ? `\n[跨项目回退召回：当前项目「${projectId}」暂无直接命中，以下来自全局其他项目]`
        : "";
      return {
        text: `${TEACHING_STYLE_INSTRUCTIONS[scope.profile.teachingStyle]}${bridgeExtra}${fallbackNote}\n\n${lines.join("\n\n")}`,
        structured: {
          projectId: searchProjectId,
          hits,
          crossProjectFallback: usedCrossFallback,
        },
      };
    }

    if (name === "trace_concept_chain") {
      const target = String(args.query_or_card_id || "").trim();
      const depth = clampMcpInt(args.depth, 2, 1, 3);
      let traceProjectId =
        explicitProjectId === "*" || scope.mode === "global" ? "*" : projectId;
      if (explicitProjectId && explicitProjectId !== "*") {
        traceProjectId = explicitProjectId;
      } else if (!explicitProjectId && scope.mode !== "global") {
        const directCard = store.getCard(target);
        if (directCard) {
          traceProjectId = directCard.projectId;
        }
      }
      let chain = store.traceChain(traceProjectId, target, depth);
      if (
        chain.rootCards.length === 0 &&
        traceProjectId !== "*" &&
        scope.mode === "global"
      ) {
        chain = store.traceChain("*", target, depth);
      }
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
        ? store.getCard(String(args.card_id).trim())
        : null;
      const existingByThread =
        !existingById && threadId ? store.getCardByThreadId(threadId) : null;
      const existing = existingById || existingByThread;

      const cardId =
        existing?.cardId ||
        (args.card_id ? String(args.card_id).trim() : "") ||
        (threadId ? deriveCardIdForThread(threadId) : generateCardId());

      const defaultTags = scope.profile.cardTemplate?.defaultTags ?? [];
      const dedupConcepts = (items: string[]): string[] => {
        const seen = new Set<string>();
        const out: string[] = [];
        for (const item of items) {
          const trimmed = item.trim();
          if (!trimmed) continue;
          const key = trimmed.toLowerCase();
          if (seen.has(key)) continue;
          seen.add(key);
          out.push(trimmed);
        }
        return out;
      };
      const concepts = Array.isArray(args.concepts)
        ? dedupConcepts([
            ...args.concepts.map((c) => String(c)),
            ...defaultTags,
          ])
        : existing?.concepts ?? dedupConcepts(defaultTags);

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
      const customSections =
        typeof args.custom_sections === "string"
          ? args.custom_sections.trim() || undefined
          : existing?.customSections;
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
        distilledMsgCount: existing ? existing.distilledMsgCount : 2,
        contentHash: "",
        customSections,
        createdAt: existing?.createdAt || now,
        updatedAt: now,
      };
      card.contentHash = computeCardContentHash(card);

      const fileMeta = writeCardToVault(scope.vaultDir, scope.threadFolder, card);
      if (existing) {
        const existingState = Array.from(store.getFileStateMap().entries()).find(
          ([, st]) => st.cardId === existing.cardId
        );
        const existingRel = existingState?.[0];
        if (existingRel && existingRel !== fileMeta.filePath) {
          const oldAbs = path.join(scope.vaultDir, ...existingRel.split("/"));
          try {
            if (fs.existsSync(oldAbs)) fs.unlinkSync(oldAbs);
          } catch {
            // Non-fatal cleanup
          }
        }
      }
      store.upsertCard(card, fileMeta);
      await this.maybeEmbedCard(store, card);

      return {
        text: `已保存蒸馏知识卡 ${card.cardId} (${fileMeta.filePath} · ${scope.mode})。`,
        structured: {
          card,
          filePath: fileMeta.filePath,
          storageMode: scope.mode,
          vaultDir: scope.vaultDir,
        },
      };
    }

    if (name === "list_knowledge_cards") {
      const mastery = args.mastery
        ? (String(args.mastery) as MasteryStatus | "all")
        : "all";
      const listProjectFilter =
        explicitProjectId ||
        (this.config.dynamicScope && scope.workspaceDir ? projectId : undefined);
      const cards = store.listCards({
        projectId: listProjectFilter,
        mastery,
        concept: args.concept ? String(args.concept) : undefined,
        limit: clampMcpInt(args.limit, 40, 1, 500),
      });
      if (cards.length === 0) {
        return { text: "当前筛选条件下没有知识卡。", structured: { cards: [] } };
      }
      const lines = cards.map(
        (c) =>
          `- [${c.cardId}] (${c.mastery}${listProjectFilter ? "" : ` · ${c.projectId}`}) ${c.coreQuestion} -> ${c.conciseAnswer.slice(0, 90)}`
      );
      return { text: lines.join("\n"), structured: { cards } };
    }

    if (name === "update_card_mastery") {
      const cardId = String(args.card_id || "").trim();
      const card = store.getCard(cardId);
      if (!card) {
        return { text: `未找到知识卡: ${cardId}`, isError: true };
      }

      if (args.mastery) {
        const m = String(args.mastery) as MasteryStatus;
        if (VALID_MASTERY.has(m)) card.mastery = m;
      }
      if (
        typeof args.add_misconception === "string" &&
        args.add_misconception.trim()
      ) {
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
      const fileMeta = writeCardToVault(scope.vaultDir, scope.threadFolder, card);
      store.upsertCard(card, fileMeta);
      await this.maybeEmbedCard(store, card);

      return {
        text: `已更新知识卡 ${card.cardId}（掌握度: ${card.mastery}）。`,
        structured: { card, filePath: fileMeta.filePath },
      };
    }

    return { text: `未知工具: ${name}`, isError: true };
  }
}

export function parseCliArgs(argv: string[]): McpServerConfig {
  let explicitVault = process.env.BLOCKMIND_VAULT?.trim() || "";
  let dbPath = process.env.BLOCKMIND_DB?.trim() || "";
  let hasExplicitThreadFolder = Boolean(process.env.BLOCKMIND_THREAD_FOLDER);
  let threadFolder = process.env.BLOCKMIND_THREAD_FOLDER || "";
  let memoryFileName = process.env.BLOCKMIND_MEMORY_FILE || "";
  let homeDir = process.env.BLOCKMIND_HOME?.trim() || "";
  let appHtmlPath = process.env.BLOCKMIND_APP_HTML?.trim() || "";

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--vault" && argv[i + 1]) {
      explicitVault = argv[++i];
    } else if (arg.startsWith("--vault=")) {
      explicitVault = arg.slice(8);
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
    } else if ((arg === "--home" || arg === "--data-dir") && argv[i + 1]) {
      homeDir = argv[++i];
    } else if (arg.startsWith("--home=")) {
      homeDir = arg.slice(7);
    } else if (arg.startsWith("--data-dir=")) {
      homeDir = arg.slice(11);
    } else if (arg === "--app-html" && argv[i + 1]) {
      appHtmlPath = argv[++i];
    } else if (arg.startsWith("--app-html=")) {
      appHtmlPath = arg.slice(11);
    }
  }

  const dynamicScope = !explicitVault;
  const globalCfg = loadGlobalConfig(homeDir || undefined);
  const vaultDir = path.resolve(
    expandHomePath(explicitVault || globalCfg.vaultPath)
  );
  const pluginData = readObsidianPluginData(vaultDir);

  if (!hasExplicitThreadFolder) {
    threadFolder = pluginData.threadFolder || globalCfg.threadFolder || "_ai_threads";
  }
  if (!memoryFileName) {
    memoryFileName =
      pluginData.memoryFileName || globalCfg.memoryFileName || "_ai_memory.md";
  }

  const resolvedDbPath = resolveDbPathForVault(vaultDir, {
    isGlobalDefault: dynamicScope,
    homeDir: homeDir || undefined,
    explicitDbPath: dbPath || undefined,
  });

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
    dbPath: resolvedDbPath,
    threadFolder,
    memoryFileName,
    projectScopeMode: pluginData.projectScopeMode,
    customProjectFolders: pluginData.customProjectFolders,
    embeddingProvider,
    embeddingModel,
    dynamicScope,
    homeDir: homeDir || undefined,
    appHtmlPath: appHtmlPath || undefined,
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
  const headerText = asciiHead.slice(0, sepIdx);
  const match = headerText.match(/content-length\s*:\s*(\d+)/i);
  if (!match) return null;
  const contentLength = parseInt(match[1], 10);
  if (!Number.isFinite(contentLength) || contentLength < 0) return null;
  return { headerBytes: sepIdx + sepLen, contentLength };
}

/**
 * Extracts complete JSON-RPC payload strings from a byte buffer supporting both
 * Content-Length framing and newline-delimited JSON without UTF-8 slicing corruption.
 */
export function extractStdioMessagesFromBuffer(state: {
  buffer: Buffer;
  useContentLength: boolean;
}): string[] {
  const out: string[] = [];
  while (state.buffer.length > 0) {
    const probeLen = Math.min(state.buffer.length, 4096);
    const asciiProbe = state.buffer.subarray(0, probeLen).toString("latin1");

    const startsLikeHeader =
      /^(?:content-length:|content-type:|[a-z-]+:\s)/i.test(asciiProbe) ||
      (asciiProbe.length < 16 &&
        "content-length:".startsWith(asciiProbe.toLowerCase()));

    if (startsLikeHeader) {
      const parsedHeader = parseStdioContentLengthHeader(asciiProbe);
      if (!parsedHeader) {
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
  if (!config.dynamicScope && !fs.existsSync(config.vaultDir)) {
    process.stderr.write(
      `[blockmind-mcp] Vault directory does not exist: ${config.vaultDir}\n`
    );
    process.exit(1);
  }
  fs.mkdirSync(config.vaultDir, { recursive: true });
  fs.mkdirSync(path.dirname(config.dbPath), { recursive: true });
  const sqliteStore = new SqliteKnowledgeStore(config.dbPath);
  const handler = new BlockMindMcpHandler(config, sqliteStore);

  const frameState = {
    buffer: Buffer.alloc(0),
    useContentLength: false,
  };

  const sendReply = (msg: Record<string, unknown>): Promise<void> => {
    const json = JSON.stringify(msg);
    const payload = frameState.useContentLength
      ? `Content-Length: ${Buffer.byteLength(json, "utf8")}\r\n\r\n${json}`
      : `${json}\n`;
    return new Promise((resolve) => {
      if (process.stdout.write(payload)) {
        resolve();
      } else {
        process.stdout.once("drain", resolve);
      }
    });
  };

  let processingChain = Promise.resolve();
  const enqueueMessage = (rawJson: string) => {
    processingChain = processingChain.then(async () => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawJson);
      } catch (err) {
        await sendReply({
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
        await sendReply({
          jsonrpc: "2.0",
          id: reqId,
          error: { code: -32600, message: "Invalid Request" },
        });
        return;
      }

      const reply = await handler.handleJsonRpc(parsed as JsonRpcRequest);
      if (reply) await sendReply(reply);
    });
  };

  let shutDown = false;
  const shutdown = (code = 0) => {
    if (shutDown) return;
    shutDown = true;
    void processingChain.finally(() => {
      try {
        handler.close();
      } catch {
        // Already closed
      }
      process.stdout.end(() => {
        process.exit(code);
      });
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

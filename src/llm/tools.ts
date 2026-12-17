import { App, TFile } from "obsidian";
import { RELATION_LABELS } from "../knowledge/hybridRetriever";
import { KnowledgeStore } from "../knowledge/knowledgeStore";
import {
  isSupportedStudyFile,
  toReadableStudyContent,
} from "../notebook/notebookParser";
import type { MasteryStatus, PluginSettings, ProjectScope } from "../types/models";
import {
  getProjectMarkdownFiles,
  isExcludedProjectPath,
  isPathInProject,
} from "../memory/projectResolver";
import { SummaryCacheStore, extractFallbackPreview } from "../memory/summaryCache";
import { BM25Index, readNoteSectionFromContent } from "../retrieval/bm25Index";
import { joinPosix, normalizeVaultPath } from "../utils/paths";
import type { LLMToolDefinition } from "./providers/types";

export const PROJECT_TOOL_DEFINITIONS: LLMToolDefinition[] = [
  {
    name: "list_project_files",
    description:
      "列出当前项目内的笔记路径与简短摘要，可按子文件夹过滤。用于了解项目里还有哪些资料可查。",
    parameters: {
      type: "object",
      properties: {
        folder: {
          type: "string",
          description: "可选子文件夹前缀（如 chapters 或 notes/week-01）",
        },
      },
    },
  },
  {
    name: "search_project_notes",
    description:
      "在当前项目笔记中进行中英文与代码标识符混合检索，查找精确符号、公式、实验数据或相关概念。",
    parameters: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "检索关键词、函数名或概念描述",
        },
        folder: {
          type: "string",
          description: "可选限定文件夹前缀",
        },
        top_k: {
          type: "number",
          description: "返回片段数量（1-8，默认 5）",
        },
      },
      required: ["query"],
    },
  },
  {
    name: "read_note_section",
    description:
      "读取当前项目内指定笔记文件及其某个标题章节的原文内容。",
    parameters: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "笔记在 Vault 中的完整相对路径（如 notes/overview.md）",
        },
        heading: {
          type: "string",
          description: "可选标题关键字，留空则读取文档开头",
        },
        max_chars: {
          type: "number",
          description: "最多返回字符数（默认 3500，最大 6000）",
        },
      },
      required: ["path"],
    },
  },
  {
    name: "recall_prior_qa",
    description:
      "在当前项目已蒸馏的问题知识库中进行混合检索，召回历史核心问答、关键概念与易错点，用于以旧带新。",
    parameters: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "待关联的主题、问题或关键术语",
        },
        concept: {
          type: "string",
          description: "可选限定概念标签",
        },
        mastery: {
          type: "string",
          description: "可选按掌握度筛选: unassessed|learning|shaky|mastered",
        },
        top_k: {
          type: "number",
          description: "返回卡片数（1-8，默认 4）",
        },
      },
      required: ["query"],
    },
  },
  {
    name: "trace_concept_chain",
    description:
      "围绕某个概念关键字或知识卡 ID 追溯项目中的前置依赖与后续演进链条。",
    parameters: {
      type: "object",
      properties: {
        query_or_card_id: {
          type: "string",
          description: "概念名称或卡片 ID (如 kc-...)",
        },
        depth: {
          type: "number",
          description: "图谱扩展跳数（1-3，默认 2）",
        },
      },
      required: ["query_or_card_id"],
    },
  },
];

export interface ExecutedToolResult {
  rawResult: string;
  summary: string;
  sourcePaths: string[];
}

const VALID_MASTERY_FILTER = new Set<string>([
  "all",
  "unassessed",
  "learning",
  "shaky",
  "mastered",
]);

function resolveToolInt(
  raw: unknown,
  fallback: number,
  min: number,
  max: number
): number {
  const n = Number(raw);
  if (!Number.isFinite(n) || Number.isNaN(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

function resolveProjectRelativeFolder(
  rawFolder: unknown,
  project: ProjectScope
): string {
  const norm = rawFolder ? normalizeVaultPath(String(rawFolder)) : "";
  if (!norm) return "";
  if (
    project.rootPrefix &&
    norm !== project.rootPrefix &&
    !norm.startsWith(`${project.rootPrefix}/`)
  ) {
    return joinPosix(project.rootPrefix, norm);
  }
  return norm;
}

/**
 * Executes strictly read-only, project-scoped lookup tools while guaranteeing
 * `_ai_threads/` and out-of-project files can never be accessed.
 */
export async function executeProjectTool(
  name: string,
  args: Record<string, unknown>,
  ctx: {
    app: App;
    bm25: BM25Index;
    summaryCache: SummaryCacheStore;
    project: ProjectScope;
    settings: PluginSettings;
    knowledgeStore?: KnowledgeStore;
    embedQuery?: (text: string) => Promise<Float32Array | null>;
  }
): Promise<ExecutedToolResult> {
  const { app, bm25, summaryCache, project, settings, knowledgeStore, embedQuery } = ctx;

  if (name === "list_project_files") {
    const rawFilter = args.folder ? normalizeVaultPath(String(args.folder)) : "";
    const scopedFilter = resolveProjectRelativeFolder(args.folder, project);
    const projectFiles = getProjectMarkdownFiles(app, project, settings);
    const files = projectFiles.filter((f) => {
      if (!rawFilter) return true;
      return (
        f.path === rawFilter ||
        f.path.startsWith(`${rawFilter}/`) ||
        (scopedFilter !== rawFilter &&
          (f.path === scopedFilter || f.path.startsWith(`${scopedFilter}/`)))
      );
    });
    const folderFilter = rawFilter;

    const slice = files.slice(0, 60);
    const lines: string[] = [];
    for (const file of slice) {
      const cached = summaryCache.getNote(file.path);
      if (cached) {
        lines.push(`- ${file.path}: ${cached.summary}`);
      } else {
        const raw = await app.vault.cachedRead(file);
        const content = toReadableStudyContent(file.path, raw);
        lines.push(`- ${file.path}: ${extractFallbackPreview(content, 100)}`);
      }
    }
    if (files.length > 60) {
      lines.push(`... 共 ${files.length} 篇，仅展示前 60 篇`);
    }

    return {
      rawResult: lines.join("\n") || "当前筛选范围内没有匹配笔记。",
      summary: `列出项目文件 (${slice.length} 篇${folderFilter ? `, 目录 ${folderFilter}` : ""})`,
      sourcePaths: [],
    };
  }

  if (name === "search_project_notes") {
    const query = String(args.query || "").trim();
    if (!query) {
      return {
        rawResult: "检索词不能为空，请提供具体的关键字或符号名。",
        summary: "检索词为空",
        sourcePaths: [],
      };
    }
    const rawFolder = args.folder ? normalizeVaultPath(String(args.folder)) : "";
    const scopedFolder = resolveProjectRelativeFolder(args.folder, project);
    const topK = resolveToolInt(args.top_k, 5, 1, 8);

    let hits = bm25
      .search(query, {
        projectId: project.id,
        folder: rawFolder || undefined,
        topK: topK + 3,
      })
      .filter((h) => !isExcludedProjectPath(h.path, settings))
      .slice(0, topK);

    if (hits.length === 0 && scopedFolder && scopedFolder !== rawFolder) {
      hits = bm25
        .search(query, {
          projectId: project.id,
          folder: scopedFolder,
          topK: topK + 3,
        })
        .filter((h) => !isExcludedProjectPath(h.path, settings))
        .slice(0, topK);
    }

    if (hits.length === 0) {
      return {
        rawResult: `未检索到与 "${query}" 相关的项目片段。`,
        summary: `检索 "${query}" (0 条命中)`,
        sourcePaths: [],
      };
    }

    const formatted = hits
      .map(
        (h, idx) =>
          `[${idx + 1}] ${h.path} § ${h.heading} (score=${h.score.toFixed(2)})\n${h.text}`
      )
      .join("\n\n---\n\n");

    const sourcePaths = Array.from(new Set(hits.map((h) => h.path)));
    return {
      rawResult: formatted,
      summary: `检索 "${query}" (${hits.length} 条命中: ${sourcePaths.join(", ")})`,
      sourcePaths,
    };
  }

  if (name === "read_note_section") {
    const rawPath = normalizeVaultPath(String(args.path || ""));
    const heading = args.heading ? String(args.heading) : undefined;
    const maxChars = resolveToolInt(args.max_chars, 3500, 500, 6000);

    if (!rawPath || isExcludedProjectPath(rawPath, settings)) {
      return {
        rawResult: `拒绝访问：路径 "${rawPath}" 属于受保护或排除目录。`,
        summary: `拒绝读取排除路径 ${rawPath}`,
        sourcePaths: [],
      };
    }

    if (!isPathInProject(rawPath, project, settings)) {
      return {
        rawResult: `拒绝访问：路径 "${rawPath}" 不在当前项目 "${project.name}" 范围内。`,
        summary: `拒绝越界读取 ${rawPath}`,
        sourcePaths: [],
      };
    }

    const file = app.vault.getAbstractFileByPath(rawPath);
    if (!(file instanceof TFile) || !isSupportedStudyFile(file)) {
      return {
        rawResult: `未找到受支持的笔记文件 (.md / .ipynb) "${rawPath}"。请先调用 list_project_files 确认准确路径。`,
        summary: `未找到文件 ${rawPath}`,
        sourcePaths: [],
      };
    }

    const rawContent = await app.vault.cachedRead(file);
    const content = toReadableStudyContent(file.path, rawContent);
    const section = readNoteSectionFromContent(content, heading, maxChars);
    return {
      rawResult: `# ${file.path} — ${section.heading}\n\n${section.text}`,
      summary: `读取 ${file.path} · ${section.heading}`,
      sourcePaths: [file.path],
    };
  }

  if (name === "recall_prior_qa") {
    if (!knowledgeStore) {
      return {
        rawResult: "当前项目尚未初始化知识蒸馏库。",
        summary: "知识库未启用",
        sourcePaths: [],
      };
    }
    const query = String(args.query || "").trim();
    if (!query) {
      return {
        rawResult: "检索词不能为空，请提供要关联的问题或关键术语。",
        summary: "查旧知词为空",
        sourcePaths: [],
      };
    }
    const conceptFilter = args.concept ? String(args.concept).trim() : undefined;
    const rawMastery = args.mastery ? String(args.mastery).trim() : "all";
    const masteryFilter = (
      VALID_MASTERY_FILTER.has(rawMastery) ? rawMastery : "all"
    ) as MasteryStatus | "all";
    const topK = resolveToolInt(args.top_k, 4, 1, 8);
    const queryVector = embedQuery ? await embedQuery(query) : null;

    const hits = knowledgeStore.searchHybrid({
      projectId: project.id,
      query,
      queryVector,
      topK,
      minScore: 0.005,
      weakCardBoost: 1.35,
      conceptFilter,
      masteryFilter,
    });

    if (hits.length === 0) {
      return {
        rawResult: `知识库中未检索到与 "${query}" 相关的历史蒸馏问答。`,
        summary: `查旧知 "${query}" (0 条命中)`,
        sourcePaths: [],
      };
    }

    const lines = hits.map((h, i) => {
      const c = h.card;
      const mis = c.misconceptions.length > 0 ? ` | 盲点:${c.misconceptions.join(";")}` : "";
      const loc = c.sourcePath ? ` (${c.sourcePath})` : "";
      return `[${i + 1}] ${c.cardId}${loc} [${c.mastery}]\n问: ${c.coreQuestion}\n结: ${c.conciseAnswer}\n概念: ${c.concepts.join(", ")}${mis}`;
    });
    const sourcePaths = Array.from(
      new Set(hits.map((h) => h.card.sourcePath).filter((p): p is string => Boolean(p)))
    );
    return {
      rawResult: lines.join("\n\n"),
      summary: `查旧知 "${query}" (${hits.length} 张卡)`,
      sourcePaths,
    };
  }

  if (name === "trace_concept_chain") {
    if (!knowledgeStore) {
      return {
        rawResult: "当前项目尚未初始化知识蒸馏库。",
        summary: "知识库未启用",
        sourcePaths: [],
      };
    }
    const target = String(args.query_or_card_id || "").trim();
    if (!target) {
      return {
        rawResult: "请提供要追溯的概念名或知识卡 ID。",
        summary: "追溯目标为空",
        sourcePaths: [],
      };
    }
    const depth = resolveToolInt(args.depth, 2, 1, 3);
    const chain = knowledgeStore.traceChain(project.id, target, depth);

    if (chain.rootCards.length === 0) {
      return {
        rawResult: `未找到与 "${target}" 相关的知识节点。`,
        summary: `追溯链 "${target}" (无节点)`,
        sourcePaths: [],
      };
    }

    const formatLoc = (sp?: string) => (sp ? ` (${sp})` : "");
    const sections: string[] = [];
    sections.push(
      `核心节点:\n${chain.rootCards
        .map(
          (c) =>
            `- [${c.cardId}]${formatLoc(c.sourcePath)} ${c.coreQuestion} -> ${c.conciseAnswer}`
        )
        .join("\n")}`
    );
    if (chain.prerequisites.length > 0) {
      sections.push(
        `前置基础链:\n${chain.prerequisites
          .map(
            (e) =>
              `- (跳${e.hop} · ${RELATION_LABELS[e.relation]}) [${e.card.cardId}]${formatLoc(e.card.sourcePath)} ${e.card.coreQuestion}: ${e.card.conciseAnswer}`
          )
          .join("\n")}`
      );
    }
    if (chain.extensions.length > 0) {
      sections.push(
        `后续延伸链:\n${chain.extensions
          .map(
            (e) =>
              `- (跳${e.hop} · ${RELATION_LABELS[e.relation]}) [${e.card.cardId}]${formatLoc(e.card.sourcePath)} ${e.card.coreQuestion}: ${e.card.conciseAnswer}`
          )
          .join("\n")}`
      );
    }
    if (chain.relatedByConcept.length > 0) {
      sections.push(
        `同概念关联卡:\n${chain.relatedByConcept
          .map((c) => `- [${c.cardId}]${formatLoc(c.sourcePath)} ${c.coreQuestion}`)
          .join("\n")}`
      );
    }
    const sourcePaths = Array.from(
      new Set(
        [
          ...chain.rootCards.map((c) => c.sourcePath),
          ...chain.prerequisites.map((e) => e.card.sourcePath),
          ...chain.extensions.map((e) => e.card.sourcePath),
        ].filter((p): p is string => Boolean(p))
      )
    );
    return {
      rawResult: sections.join("\n\n"),
      summary: `追溯 "${target}" (前置 ${chain.prerequisites.length} / 延伸 ${chain.extensions.length})`,
      sourcePaths,
    };
  }

  return {
    rawResult: `未知工具: ${name}`,
    summary: `未知工具 ${name}`,
    sourcePaths: [],
  };
}

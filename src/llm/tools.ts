import { App, TFile } from "obsidian";
import { toReadableStudyContent } from "../notebook/notebookParser";
import type { PluginSettings, ProjectScope } from "../types/models";
import {
  getProjectMarkdownFiles,
  isExcludedProjectPath,
  isPathInProject,
} from "../memory/projectResolver";
import { SummaryCacheStore, extractFallbackPreview } from "../memory/summaryCache";
import { BM25Index, readNoteSectionFromContent } from "../retrieval/bm25Index";
import { normalizeVaultPath } from "../utils/paths";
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
];

export interface ExecutedToolResult {
  rawResult: string;
  summary: string;
  sourcePaths: string[];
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
  }
): Promise<ExecutedToolResult> {
  const { app, bm25, summaryCache, project, settings } = ctx;

  if (name === "list_project_files") {
    const folderFilter = args.folder
      ? normalizeVaultPath(String(args.folder))
      : "";
    const files = getProjectMarkdownFiles(app, project, settings).filter((f) => {
      if (!folderFilter) return true;
      return (
        f.path === folderFilter || f.path.startsWith(`${folderFilter}/`)
      );
    });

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
    const folder = args.folder ? normalizeVaultPath(String(args.folder)) : "";
    const topK = Math.min(8, Math.max(1, Number(args.top_k || 5)));

    const hits = bm25
      .search(query, {
        projectId: project.id,
        folder: folder || undefined,
        topK: topK + 3,
      })
      .filter((h) => !isExcludedProjectPath(h.path, settings))
      .slice(0, topK);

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
    const maxChars = Math.min(6000, Math.max(500, Number(args.max_chars || 3500)));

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
    if (!(file instanceof TFile)) {
      return {
        rawResult: `未找到笔记文件 "${rawPath}"。请先调用 list_project_files 确认准确路径。`,
        summary: `未找到文件 ${rawPath}`,
        sourcePaths: [],
      };
    }

    const rawContent = await app.vault.cachedRead(file);
    const content = toReadableStudyContent(file.path, rawContent);
    const section = readNoteSectionFromContent(content, heading, maxChars);
    return {
      rawResult: `# ${file.path} — ${section.heading}\n\n${section.text}`,
      summary: `读取 ${file.path} § ${section.heading}`,
      sourcePaths: [file.path],
    };
  }

  return {
    rawResult: `未知工具: ${name}`,
    summary: `未知工具 ${name}`,
    sourcePaths: [],
  };
}

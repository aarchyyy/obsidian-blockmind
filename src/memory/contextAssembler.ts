import { App, TFile } from "obsidian";
import { isNotebookPath, toReadableStudyContent } from "../notebook/notebookParser";
import type {
  ContextProvenance,
  MemoryMode,
  ParsedBlock,
  PluginSettings,
  ThreadDocument,
  ThreadMessage,
  ThreadReference,
} from "../types/models";
import { shortHash } from "../utils/hash";
import { dirnamePosix } from "../utils/paths";
import { estimateTokens, truncateToTokens } from "../utils/tokens";
import { BM25Index, SearchHit } from "../retrieval/bm25Index";
import {
  getProjectMarkdownFiles,
  isExcludedProjectPath,
  readProjectMemoryFile,
  resolveProjectForPath,
} from "./projectResolver";
import { SummaryService, splitTopSections } from "./summaryService";

export interface ContextTurnMessage {
  role: "user" | "assistant";
  content: string;
}

export interface AssembledContext {
  stageKey: string;
  stageHash: string;
  /**
   * Byte-identical across all paragraphs within the same stage so Prompt Prefix
   * Caching hits on Anthropic, OpenAI, DeepSeek, and Gemini.
   */
  stablePrefix: {
    systemPrompt: string;
    stageContextBlock: string;
  };
  /**
   * Per-paragraph / per-turn isolated suffix placed strictly AFTER the fork boundary.
   */
  forkSuffix: {
    anchorContextMessage: string;
    historyMessages: ContextTurnMessage[];
    userMessage: string;
  };
  provenance: ContextProvenance;
}

export interface AssembleContextInput {
  sourcePath: string;
  sourceContent: string;
  allBlocks: ParsedBlock[];
  targetBlock: ParsedBlock;
  existingThread?: ThreadDocument;
  userQuestion: string;
  selectedQuote?: string;
  explicitReferences?: ThreadReference[];
  memoryModeOverride?: MemoryMode;
  signal?: AbortSignal;
}

const STATIC_SYSTEM_PROMPT = [
  "你是 BlockMind，嵌入在用户 Obsidian 知识库中的专业学习伙伴。",
  "核心工作准则：",
  "1. 每次对话严格围绕用户当前锚定的【目标段落】展开，既掌握整个项目脉络与当前阶段上下文，又绝不被其他无关段落的对话污染。",
  "2. 回答精准、深入、结构清晰，可直接引用项目中的精确术语、参数、公式或文件名。",
  "3. 若当前阶段摘要未能覆盖某处跨文档细节，且已提供项目检索/读取工具，请主动调用工具核实后再作答，切勿编造笔记中不存在的数据。",
  "4. 若发现原段落已被用户修改（见变更提示），请优先依据最新段落内容作答并指出差异。",
].join("\n");

function get1HopLinkedPaths(app: App, sourcePath: string): Set<string> {
  const linked = new Set<string>();
  const resolved = app.metadataCache?.resolvedLinks;
  if (!resolved) return linked;

  const outLinks = resolved[sourcePath];
  if (outLinks) {
    for (const target of Object.keys(outLinks)) {
      linked.add(target);
    }
  }
  for (const [src, targets] of Object.entries(resolved)) {
    if (targets && Object.prototype.hasOwnProperty.call(targets, sourcePath)) {
      linked.add(src);
    }
  }
  return linked;
}

function getStageSectionName(block: ParsedBlock): string {
  if (block.headingPath.length === 0) return "__root__";
  return block.headingPath.slice(0, 2).join(" > ");
}

function extractCurrentSectionText(
  readableContent: string,
  targetBlock: ParsedBlock,
  sourcePath: string
): {
  currentSectionTitle: string;
  currentSectionText: string;
  priorSectionsStartLine: number;
  currentSectionStartLine: number;
  currentSectionEndLine: number;
} {
  const slices = splitTopSections(readableContent);
  if (slices.length === 0) {
    return {
      currentSectionTitle: "正文",
      currentSectionText: readableContent,
      priorSectionsStartLine: 0,
      currentSectionStartLine: 0,
      currentSectionEndLine: readableContent.split(/\r?\n/).length - 1,
    };
  }

  let matched: (typeof slices)[number] | undefined;
  if (isNotebookPath(sourcePath)) {
    const snippet = targetBlock.cleanText.slice(0, 60).trim();
    if (snippet) {
      matched = slices.find((s) => s.text.includes(snippet));
    }
    if (!matched && targetBlock.headingPath.length > 0) {
      for (let i = targetBlock.headingPath.length - 1; i >= 0; i--) {
        const h = targetBlock.headingPath[i];
        matched = slices.find((s) => s.heading === h);
        if (matched) break;
      }
    }
  } else {
    matched = slices.find(
      (s) =>
        targetBlock.startLine >= s.startLine &&
        targetBlock.startLine <= s.endLine
    );
  }
  if (!matched) {
    matched = slices[slices.length - 1];
  }

  return {
    currentSectionTitle: matched.heading,
    currentSectionText: matched.text,
    priorSectionsStartLine: slices[0].startLine,
    currentSectionStartLine: matched.startLine,
    currentSectionEndLine: matched.endLine,
  };
}

/**
 * Formats isolated thread history while applying Tool Result Pruning:
 * full tool payloads from older rounds are collapsed to 1-line stubs so multi-turn
 * conversations don't re-bill thousands of retrieved tokens on every reply.
 */
export function formatThreadHistoryWithPruning(
  thread: ThreadDocument | undefined,
  maxHistoryTokens = 8000
): ContextTurnMessage[] {
  if (!thread || thread.messages.length === 0) return [];

  let messages = thread.messages;
  const headerTurns: ContextTurnMessage[] = [];
  let usedTokens = 0;

  if (thread.rollingSummary?.text) {
    const sumTurn: ContextTurnMessage = {
      role: "user",
      content: `[本段前期对话压缩摘要]\n${thread.rollingSummary.text}`,
    };
    const ackTurn: ContextTurnMessage = {
      role: "assistant",
      content: "明白，我将结合这段历史讨论结论继续深入解答。",
    };
    headerTurns.push(sumTurn, ackTurn);
    usedTokens +=
      estimateTokens(sumTurn.content) + estimateTokens(ackTurn.content);

    const idx = messages.findIndex(
      (m) => m.id === thread.rollingSummary?.upToMessageId
    );
    if (idx >= 0) {
      // Keep at least last 4 messages verbatim after summary
      const keepStart = Math.min(idx + 1, Math.max(0, messages.length - 4));
      messages = messages.slice(keepStart);
    }
  }

  // Only keep full raw tool results on the very last assistant message if needed; prune all earlier ones
  const lastAssistantIdx = (() => {
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].role === "assistant") return i;
    }
    return -1;
  })();

  const formattedAll: ContextTurnMessage[] = [];
  for (let i = 0; i < messages.length; i++) {
    const msg: ThreadMessage = messages[i];
    let body = msg.content;

    if (msg.role === "user" && msg.quote) {
      body = `[划词引用]\n> ${msg.quote}\n\n${body}`;
    }

    if (msg.role === "assistant" && msg.toolCalls && msg.toolCalls.length > 0) {
      const isLatestAssistant = i === lastAssistantIdx;
      const toolStubs = msg.toolCalls.map((tc) => {
        if (!isLatestAssistant || tc.pruned || !tc.rawResult) {
          return `[已查阅项目资料(已折叠): ${tc.summary}]`;
        }
        return `[已查阅项目资料: ${tc.summary}]`;
      });
      body = `${toolStubs.join("\n")}\n\n${body}`;
    }

    formattedAll.push({
      role: msg.role,
      content: body,
    });
  }

  // Walk backwards from newest messages so history never exceeds `maxHistoryTokens`
  // while always preserving at least the latest 2 turns.
  const keptTail: ContextTurnMessage[] = [];
  for (let i = formattedAll.length - 1; i >= 0; i--) {
    const turn = formattedAll[i];
    const tok = estimateTokens(turn.content);
    const mustKeep = keptTail.length < 2;
    if (!mustKeep && usedTokens + tok > maxHistoryTokens) {
      break;
    }
    keptTail.push(turn);
    usedTokens += tok;
  }
  keptTail.reverse();

  return [...headerTurns, ...keptTail];
}

/**
 * Assembles the 4-layer isolated prompt following the Stage-Base Prefix Fork pattern:
 * - Layer 1 + Layer 2 live in `stablePrefix` (100% deterministic & byte-identical across
 *   all blocks in the same stage -> hits Prompt Prefix Caching).
 * - Layer 3 (anchor block + local retrieval + stale diff) + Layer 4 (isolated block history)
 *   live strictly in `forkSuffix`.
 */
export class ContextAssembler {
  constructor(
    private app: App,
    private bm25: BM25Index,
    private summaryService: SummaryService,
    private getSettings: () => PluginSettings
  ) {}

  async assemble(input: AssembleContextInput): Promise<AssembledContext> {
    const settings = this.getSettings();
    const project = resolveProjectForPath(input.sourcePath, settings);
    const effectiveMode: MemoryMode =
      input.memoryModeOverride ||
      input.existingThread?.memoryMode ||
      settings.defaultMemoryMode;

    const stageSectionName = getStageSectionName(input.targetBlock);
    const stageKey = `${project.id}::${input.sourcePath}::${stageSectionName}::${effectiveMode}`;

    const projectFiles = getProjectMarkdownFiles(this.app, project, settings);
    const memoryFileContent = await readProjectMemoryFile(
      this.app,
      project,
      settings
    );

    const readableSourceContent = toReadableStudyContent(
      input.sourcePath,
      input.sourceContent
    );

    const {
      currentSectionTitle,
      currentSectionText,
      currentSectionStartLine,
      currentSectionEndLine,
    } = extractCurrentSectionText(
      readableSourceContent,
      input.targetBlock,
      input.sourcePath
    );

    const fullDocTokens = estimateTokens(readableSourceContent);
    const shouldDegradeToStage =
      effectiveMode === "stage" ||
      (effectiveMode === "auto" &&
        fullDocTokens > settings.stageDegradeThresholdTokens);

    // Build deterministic Layer 1 + Layer 2 inside `stablePrefix`
    // CRITICAL INVARIANT: Never depend on targetBlock.text, userQuestion, timestamps, or thread history here!
    const prefixSections: string[] = [];
    prefixSections.push(`当前项目: ${project.name} (${project.id})`);
    prefixSections.push(`当前笔记: ${input.sourcePath}`);
    prefixSections.push(`当前阶段章节: ${stageSectionName}`);

    if (memoryFileContent) {
      prefixSections.push(
        `## [项目可控记忆 (${settings.memoryFileName})]\n${memoryFileContent}`
      );
    }

    const stageBudgetTokens = Math.floor(settings.maxContextTokens * 0.62);

    if (effectiveMode === "auto" || effectiveMode === "project") {
      const skeleton = await this.summaryService.getProjectSkeleton(
        project,
        projectFiles,
        40
      );
      if (skeleton.trim()) {
        prefixSections.push(
          `## [Layer 1: 项目全局记忆骨架]\n${truncateToTokens(skeleton, Math.floor(stageBudgetTokens * 0.3))}`
        );
      }
    }

    if (effectiveMode === "section") {
      prefixSections.push(
        `## [Layer 2: 仅当前章节原文 (${currentSectionTitle})]\n${truncateToTokens(currentSectionText, stageBudgetTokens)}`
      );
    } else if (shouldDegradeToStage) {
      const folderPath = dirnamePosix(input.sourcePath);
      const stageFolderText = await this.summaryService.getFolderStageSummary(
        folderPath,
        projectFiles,
        input.sourcePath,
        { allowLlm: true, signal: input.signal }
      );
      if (stageFolderText.trim()) {
        prefixSections.push(
          `## [Layer 2A: 当前目录同阶段文档摘要]\n${truncateToTokens(stageFolderText, Math.floor(stageBudgetTokens * 0.2))}`
        );
      }

      // Prior sections in current note compressed into deterministic section summaries
      const sourceFile = this.app.vault.getAbstractFileByPath(input.sourcePath);
      let priorSummaryLines: string[] = [];
      if (sourceFile instanceof TFile) {
        const noteSum = await this.summaryService.getNoteSummary(sourceFile, {
          allowLlm: true,
          signal: input.signal,
        });
        priorSummaryLines = noteSum.sections
          .filter((sec) => sec.endLine < currentSectionStartLine)
          .map((sec) => `- **${sec.heading}**: ${sec.summary}`);
      }
      if (priorSummaryLines.length > 0) {
        prefixSections.push(
          `## [Layer 2B: 本篇前序章节阶段记忆]\n${truncateToTokens(priorSummaryLines.join("\n"), Math.floor(stageBudgetTokens * 0.25))}`
        );
      }

      prefixSections.push(
        `## [Layer 2C: 当前所在章节完整原文 (${currentSectionTitle})]\n${truncateToTokens(currentSectionText, Math.floor(stageBudgetTokens * 0.45))}`
      );
    } else {
      // Full document fits within threshold
      if (effectiveMode === "project") {
        const folderPath = dirnamePosix(input.sourcePath);
        const stageFolderText = await this.summaryService.getFolderStageSummary(
          folderPath,
          projectFiles,
          input.sourcePath,
          { allowLlm: true, signal: input.signal }
        );
        if (stageFolderText.trim()) {
          prefixSections.push(
            `## [Layer 2A: 同目录文档摘要]\n${truncateToTokens(stageFolderText, Math.floor(stageBudgetTokens * 0.2))}`
          );
        }
      }

      const maxDocTokens = Math.floor(stageBudgetTokens * 0.65);
      prefixSections.push(
        `## [Layer 2: 当前笔记完整正文]\n${truncateToTokens(readableSourceContent, maxDocTokens)}`
      );
    }

    const stageContextBlock = prefixSections.join("\n\n");
    const stageHash = shortHash(
      `${STATIC_SYSTEM_PROMPT}\n---\n${stageContextBlock}`,
      16
    );

    // Build Fork Suffix (strictly isolated per block + per question)
    const suffixParts: string[] = [];
    const blockIdx = input.allBlocks.findIndex(
      (b) => b.startLine === input.targetBlock.startLine
    );
    const prevSibling = blockIdx > 0 ? input.allBlocks[blockIdx - 1] : undefined;
    const nextSibling =
      blockIdx >= 0 && blockIdx + 1 < input.allBlocks.length
        ? input.allBlocks[blockIdx + 1]
        : undefined;

    suffixParts.push("## [Layer 3: 当前焦点锚定段落]");
    suffixParts.push(
      `位置: ${input.sourcePath} | 路径: ${input.targetBlock.headingPath.join(" > ") || "正文"} | 块类型: ${input.targetBlock.type}`
    );
    if (prevSibling) {
      suffixParts.push(`前邻段落参考:\n${prevSibling.cleanText}`);
    }
    suffixParts.push(
      `【当前重点提问段落】:\n${input.targetBlock.cleanText}`
    );
    if (nextSibling) {
      suffixParts.push(`后邻段落参考:\n${nextSibling.cleanText}`);
    }

    if (input.selectedQuote?.trim()) {
      suffixParts.push(`【用户划词聚焦】:\n> ${input.selectedQuote.trim()}`);
    }

    // Stale Paragraph Diff Awareness
    if (
      input.existingThread &&
      input.existingThread.blockHash !== input.targetBlock.contentHash
    ) {
      suffixParts.push(
        [
          "【原段落已更新提示】",
          "注意：原笔记中的此段落自上次提问后已被作者修改。",
          `上次提问时旧版本摘要: ${input.existingThread.blockExcerpt}`,
          `当前最新原文见上方【当前重点提问段落】，请严格以最新原文为准并留意数值或结论变化。`,
        ].join("\n")
      );
    }

    // Pre-flight BM25 + 1-hop wikilink retrieval (strictly excludes _ai_threads/ and ignored paths)
    let retrievedHits: SearchHit[] = [];
    if (effectiveMode !== "section") {
      const linkedBoostPaths = get1HopLinkedPaths(this.app, input.sourcePath);
      const topK = settings.enableTools ? 4 : 8;
      const query = `${input.targetBlock.cleanText.slice(0, 300)} ${input.userQuestion}`;
      const rawHits = this.bm25.search(query, {
        projectId: project.id,
        linkedBoostPaths,
        topK: topK + 4,
      });

      // Deduplicate against excluded paths and the already-verbatim current section
      retrievedHits = rawHits
        .filter((hit) => {
          if (isExcludedProjectPath(hit.path, settings)) return false;
          if (
            hit.path === input.sourcePath &&
            hit.heading === currentSectionTitle &&
            currentSectionEndLine >= currentSectionStartLine
          ) {
            return false;
          }
          return true;
        })
        .slice(0, topK);

      if (retrievedHits.length > 0) {
        const snippetBlocks = retrievedHits.map(
          (h, idx) =>
            `[检索片段 ${idx + 1}: ${h.path} § ${h.heading}]\n${truncateToTokens(h.text, 350)}`
        );
        suffixParts.push(
          `## [自动召回的相关项目片段]\n${snippetBlocks.join("\n\n")}`
        );
      }
    }

    // Explicit user-attached @references to other historical Q&As (only when explicitly requested)
    if (input.explicitReferences && input.explicitReferences.length > 0) {
      const refBlocks = input.explicitReferences.map(
        (ref, idx) =>
          `[显式引用历史问答 ${idx + 1} | 来源 ${ref.sourcePath} | 段落: ${ref.blockExcerpt.slice(0, 80)}]\n${ref.snippet}`
      );
      suffixParts.push(
        `## [用户显式引用的历史问答]\n${refBlocks.join("\n\n")}`
      );
    }

    const anchorContextMessage = suffixParts.join("\n\n");
    const historyBudgetTokens = Math.max(
      1200,
      Math.floor(settings.maxContextTokens * 0.28)
    );
    const historyMessages = formatThreadHistoryWithPruning(
      input.existingThread,
      historyBudgetTokens
    );

    const prefixTokenEstimate =
      estimateTokens(STATIC_SYSTEM_PROMPT) + estimateTokens(stageContextBlock);
    const suffixTokenEstimate =
      estimateTokens(anchorContextMessage) +
      historyMessages.reduce((sum, m) => sum + estimateTokens(m.content), 0) +
      estimateTokens(input.userQuestion);

    const provenance: ContextProvenance = {
      effectiveMode,
      degradedToStage: shouldDegradeToStage,
      stageKey,
      stageHash,
      prefixTokenEstimate,
      suffixTokenEstimate,
      totalTokenEstimate: prefixTokenEstimate + suffixTokenEstimate,
      memoryFileIncluded: Boolean(memoryFileContent),
      retrievedSources: retrievedHits.map((h) => ({
        path: h.path,
        heading: h.heading,
        score: Number(h.score.toFixed(2)),
      })),
      toolSources: [],
    };

    return {
      stageKey,
      stageHash,
      stablePrefix: {
        systemPrompt: STATIC_SYSTEM_PROMPT,
        stageContextBlock,
      },
      forkSuffix: {
        anchorContextMessage,
        historyMessages,
        userMessage: input.userQuestion,
      },
      provenance,
    };
  }
}

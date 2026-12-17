import { App, TFile } from "obsidian";
import { KnowledgeStore } from "../knowledge/knowledgeStore";
import {
  TEACHING_STYLE_INSTRUCTIONS,
  readProjectLearningProfile,
} from "../knowledge/profileResolver";
import { isNotebookPath, toReadableStudyContent } from "../notebook/notebookParser";
import type {
  BridgedCardSummary,
  ContextProvenance,
  MasteryStatus,
  MemoryMode,
  ParsedBlock,
  PluginSettings,
  ProjectLearningProfile,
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
    turnContextMessage?: string;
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
  retrievalQuery?: string;
  selectedQuote?: string;
  explicitReferences?: ThreadReference[];
  memoryModeOverride?: MemoryMode;
  signal?: AbortSignal;
}

const ANCHOR_ID_LINE_RE = /\s*\^ai-[a-z0-9]{6,12}(?=\s*$)/gm;

function stripAnchorIds(text: string): string {
  return text.replace(ANCHOR_ID_LINE_RE, "");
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
    if (!matched) {
      matched = slices[0];
    }
  } else {
    matched = slices.find(
      (s) =>
        targetBlock.startLine >= s.startLine &&
        targetBlock.startLine <= s.endLine
    );
    if (!matched && targetBlock.headingPath.length > 0) {
      for (let i = targetBlock.headingPath.length - 1; i >= 0; i--) {
        const h = targetBlock.headingPath[i];
        matched = slices.find((s) => s.heading === h);
        if (matched) break;
      }
    }
    if (!matched) {
      matched = slices[0];
    }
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

  // Ensure keptTail always starts cleanly on a `user` turn (never an orphaned assistant turn)
  if (keptTail.length > 0 && keptTail[0].role === "assistant") {
    keptTail.shift();
  }

  return [...headerTurns, ...keptTail];
}

/**
 * Assembles the 4-layer isolated prompt following the Stage-Base Prefix Fork pattern:
 * - Layer 1 + Layer 2 live in `stablePrefix` (100% deterministic & byte-identical across
 *   all blocks in the same stage -> hits Prompt Prefix Caching).
 * - Layer 3 (anchor block + local retrieval + stale diff) + Layer 4 (isolated block history)
 *   live strictly in `forkSuffix`.
 */
export type QueryEmbeddingRunner = (
  text: string,
  profile: ProjectLearningProfile,
  signal?: AbortSignal
) => Promise<Float32Array | null>;

const MASTERY_BRIEF_LABEL: Record<MasteryStatus, string> = {
  unassessed: "未评估",
  learning: "待消化",
  shaky: "待巩固",
  mastered: "已掌握",
};

export class ContextAssembler {
  constructor(
    private app: App,
    private bm25: BM25Index,
    private summaryService: SummaryService,
    private getSettings: () => PluginSettings,
    private knowledgeStore?: KnowledgeStore,
    private embedQuery?: QueryEmbeddingRunner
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

    const readableSourceContent = stripAnchorIds(
      toReadableStudyContent(input.sourcePath, input.sourceContent)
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

    const isFullDocPrefix =
      effectiveMode !== "section" && !shouldDegradeToStage;
    const effectiveStageKey = `${project.id}::${input.sourcePath}::${
      isFullDocPrefix ? "__full__" : stageSectionName
    }::${effectiveMode}`;

    // Build deterministic Layer 1 + Layer 2 inside `stablePrefix`
    // CRITICAL INVARIANT: Never depend on targetBlock.text, userQuestion, timestamps, or thread history here!
    const stageBudgetTokens = Math.floor(settings.maxContextTokens * 0.62);
    const prefixSections: string[] = [];
    prefixSections.push(`当前项目: ${project.name} (${project.id})`);
    prefixSections.push(`当前笔记: ${input.sourcePath}`);
    prefixSections.push(
      `当前阶段章节: ${isFullDocPrefix ? "全篇" : stageSectionName}`
    );

    if (memoryFileContent) {
      const cappedMem = truncateToTokens(
        memoryFileContent,
        Math.floor(stageBudgetTokens * 0.25)
      );
      prefixSections.push(
        `## [项目可控记忆 (${settings.memoryFileName})]\n${cappedMem}`
      );
    }

    // Generate stage summaries BEFORE skeleton so fresh summaries appear in Layer 1 on the same turn
    let precomputedStageFolderText = "";
    let precomputedPriorSummaryLines: string[] = [];

    if (effectiveMode !== "section" && shouldDegradeToStage) {
      const folderPath = dirnamePosix(input.sourcePath);
      precomputedStageFolderText =
        await this.summaryService.getFolderStageSummary(
          folderPath,
          projectFiles,
          input.sourcePath,
          { llmMode: "auto", signal: input.signal }
        );

      const sourceFile = this.app.vault.getAbstractFileByPath(input.sourcePath);
      if (sourceFile instanceof TFile) {
        const noteSum = await this.summaryService.getNoteSummary(sourceFile, {
          llmMode: "auto",
          maxSectionEndLine: currentSectionStartLine,
          signal: input.signal,
        });
        precomputedPriorSummaryLines = noteSum.sections
          .filter((sec) => sec.endLine < currentSectionStartLine)
          .map((sec) => `- **${sec.heading}**: ${sec.summary}`);
      }
    } else if (effectiveMode === "project" && !shouldDegradeToStage) {
      const folderPath = dirnamePosix(input.sourcePath);
      precomputedStageFolderText =
        await this.summaryService.getFolderStageSummary(
          folderPath,
          projectFiles,
          input.sourcePath,
          { llmMode: "auto", signal: input.signal }
        );
    }

    if (effectiveMode === "auto" || effectiveMode === "project") {
      const skeleton = await this.summaryService.getProjectSkeleton(
        project,
        projectFiles,
        40
      );
      if (skeleton.trim()) {
        prefixSections.push(
          `## [Layer 1: 项目全局记忆骨架]\n${truncateToTokens(skeleton, Math.floor(stageBudgetTokens * 0.22))}`
        );
      }
    }

    if (effectiveMode === "section") {
      prefixSections.push(
        `## [Layer 2: 仅当前章节原文 (${currentSectionTitle})]\n${truncateToTokens(currentSectionText, Math.floor(stageBudgetTokens * 0.75))}`
      );
    } else if (shouldDegradeToStage) {
      if (precomputedStageFolderText.trim()) {
        prefixSections.push(
          `## [Layer 2A: 当前目录同阶段文档摘要]\n${truncateToTokens(precomputedStageFolderText, Math.floor(stageBudgetTokens * 0.16))}`
        );
      }
      if (precomputedPriorSummaryLines.length > 0) {
        prefixSections.push(
          `## [Layer 2B: 本篇前序章节阶段记忆]\n${truncateToTokens(precomputedPriorSummaryLines.join("\n"), Math.floor(stageBudgetTokens * 0.18))}`
        );
      }
      prefixSections.push(
        `## [Layer 2C: 当前所在章节完整原文 (${currentSectionTitle})]\n${truncateToTokens(currentSectionText, Math.floor(stageBudgetTokens * 0.36))}`
      );
    } else {
      if (effectiveMode === "project" && precomputedStageFolderText.trim()) {
        prefixSections.push(
          `## [Layer 2A: 同目录文档摘要]\n${truncateToTokens(precomputedStageFolderText, Math.floor(stageBudgetTokens * 0.18))}`
        );
      }
      const maxDocTokens = Math.floor(stageBudgetTokens * 0.5);
      prefixSections.push(
        `## [Layer 2: 当前笔记完整正文]\n${truncateToTokens(readableSourceContent, maxDocTokens)}`
      );
    }

    const stageContextBlock = prefixSections.join("\n\n");
    const stageHash = shortHash(
      `${STATIC_SYSTEM_PROMPT}\n---\n${stageContextBlock}`,
      16
    );

    const historyBudgetTokens = Math.max(
      1200,
      Math.floor(settings.maxContextTokens * 0.28)
    );
    const historyMessages = formatThreadHistoryWithPruning(
      input.existingThread,
      historyBudgetTokens
    );

    // Static anchor block parts (stable across turns of the same block)
    const staticSuffixParts: string[] = [];
    const blockIdx = input.allBlocks.findIndex(
      (b) => b.startLine === input.targetBlock.startLine
    );
    const prevSibling = blockIdx > 0 ? input.allBlocks[blockIdx - 1] : undefined;
    const nextSibling =
      blockIdx >= 0 && blockIdx + 1 < input.allBlocks.length
        ? input.allBlocks[blockIdx + 1]
        : undefined;

    staticSuffixParts.push("## [Layer 3: 当前焦点锚定段落]");
    staticSuffixParts.push(
      `位置: ${input.sourcePath} | 路径: ${input.targetBlock.headingPath.join(" > ") || "正文"} | 块类型: ${input.targetBlock.type}`
    );
    if (prevSibling) {
      staticSuffixParts.push(
        `前邻段落参考:\n${truncateToTokens(stripAnchorIds(prevSibling.cleanText), 400)}`
      );
    }
    staticSuffixParts.push(
      `【当前重点提问段落】:\n${stripAnchorIds(input.targetBlock.cleanText)}`
    );
    if (nextSibling) {
      staticSuffixParts.push(
        `后邻段落参考:\n${truncateToTokens(stripAnchorIds(nextSibling.cleanText), 400)}`
      );
    }

    // Stale Paragraph Diff Awareness
    if (
      input.existingThread &&
      input.existingThread.blockHash !== input.targetBlock.contentHash
    ) {
      staticSuffixParts.push(
        [
          "【原段落已更新提示】",
          "注意：原笔记中的此段落自上次提问后已被作者修改。",
          `上次提问时旧版本摘要: ${input.existingThread.blockExcerpt}`,
          `当前最新原文见上方【当前重点提问段落】，请严格以最新原文为准并留意数值或结论变化。`,
        ].join("\n")
      );
    }

    const profile = await readProjectLearningProfile(this.app, project, settings);

    // Dynamic per-turn context parts (turn 1 -> appended to anchorContextMessage; turn 2+ -> turnContextMessage)
    const dynamicTurnParts: string[] = [];
    if (input.selectedQuote?.trim()) {
      dynamicTurnParts.push(`【用户划词聚焦】:\n> ${input.selectedQuote.trim()}`);
    }

    const cleanedRetrievalQ = (input.retrievalQuery ?? input.userQuestion)
      .replace(/^\[(?:掌握度检验请求|掌握度评估请求|出题检验)\]\s*/g, "")
      .trim();
    const enrichedQuery = [
      input.targetBlock.headingPath.join(" "),
      input.targetBlock.cleanText.slice(0, 240),
      input.selectedQuote?.slice(0, 140) || "",
      cleanedRetrievalQ.slice(0, 240),
    ]
      .filter(Boolean)
      .join(" ");

    // Pre-flight BM25 + 1-hop wikilink retrieval (strictly excludes _ai_threads/ and ignored paths)
    let retrievedHits: SearchHit[] = [];
    if (effectiveMode !== "section") {
      const linkedBoostPaths = get1HopLinkedPaths(this.app, input.sourcePath);
      const topK = settings.enableTools ? 3 : 5;
      const rawHits = this.bm25.search(enrichedQuery, {
        projectId: project.id,
        linkedBoostPaths,
        topK: topK + 4,
      });

      const targetTrimmed = stripAnchorIds(input.targetBlock.cleanText).trim();
      retrievedHits = rawHits
        .filter((hit) => {
          if (isExcludedProjectPath(hit.path, settings)) return false;
          if (isFullDocPrefix && hit.path === input.sourcePath) {
            return false;
          }
          const cleanHitHeading = hit.heading
            .replace(/\s*\(片段\s*\d+\)\s*$/, "")
            .trim();
          if (
            hit.path === input.sourcePath &&
            cleanHitHeading === currentSectionTitle &&
            currentSectionEndLine >= currentSectionStartLine
          ) {
            return false;
          }
          if (hit.text.trim() === targetTrimmed) {
            return false;
          }
          return true;
        })
        .slice(0, topK);

      if (retrievedHits.length > 0) {
        const snippetBlocks = retrievedHits.map(
          (h, idx) =>
            `[检索片段 ${idx + 1}: ${h.path} · ${h.heading}]\n${truncateToTokens(h.text, 280)}`
        );
        dynamicTurnParts.push(
          `## [自动召回的相关项目片段]\n${snippetBlocks.join("\n\n")}`
        );
      }
    }

    // Bridged Knowledge Cards ("以旧带新") injected cleanly (no stablePrefix churn)
    let bridgedCards: BridgedCardSummary[] = [];
    const bridgeEnabled =
      input.existingThread?.bridgeEnabled ?? profile.enableBridgeByDefault;

    if (
      bridgeEnabled &&
      this.knowledgeStore &&
      this.knowledgeStore.getCardsForProject(project.id).length > 0
    ) {
      const alreadyBridgedIds = new Set<string>();
      for (const m of input.existingThread?.messages ?? []) {
        for (const bc of m.provenance?.bridgedCards ?? []) {
          alreadyBridgedIds.add(bc.cardId);
        }
      }

      const bridgeQuery = enrichedQuery;
      let queryVector: Float32Array | null = null;
      if (profile.embedding?.enabled && this.embedQuery) {
        queryVector = await this.embedQuery(bridgeQuery, profile, input.signal);
      }

      const recalled = this.knowledgeStore.searchHybrid({
        projectId: project.id,
        query: bridgeQuery,
        queryVector,
        topK: profile.recallTopK,
        minScore: profile.minRecallScore,
        weakCardBoost: profile.weakCardBoost,
        excludeThreadId: input.existingThread?.threadId,
        excludeCardIds: alreadyBridgedIds,
      });

      if (recalled.length > 0) {
        const bridgeLines: string[] = [];
        let bridgeTok = 0;
        const maxTok = profile.maxBridgeTokens;

        for (const hit of recalled) {
          const c = hit.card;
          const viaTag = hit.relationHint ? `·${hit.relationHint}` : "";
          const misTail =
            c.misconceptions.length > 0
              ? ` | 易错:${c.misconceptions[0]}`
              : "";
          const rawLine = `- [${c.cardId}|${MASTERY_BRIEF_LABEL[c.mastery]}${viaTag}] 问:${c.coreQuestion} -> 结:${c.conciseAnswer}${misTail}`;
          const lineTok = estimateTokens(rawLine);

          if (bridgeLines.length > 0 && bridgeTok + lineTok > maxTok) {
            break;
          }
          const finalLine =
            lineTok > maxTok ? truncateToTokens(rawLine, maxTok) : rawLine;
          bridgeLines.push(finalLine);
          bridgeTok += estimateTokens(finalLine);
          bridgedCards.push({
            cardId: c.cardId,
            coreQuestion: c.coreQuestion,
            sourcePath: c.sourcePath,
            blockId: c.blockId,
            threadId: c.threadId,
            mastery: c.mastery,
            relationHint: hit.relationHint,
          });
        }

        if (bridgeLines.length > 0) {
          const styleHint = TEACHING_STYLE_INSTRUCTIONS[profile.teachingStyle];
          const extraHint = profile.customBridgeInstruction
            ? `\n附加要求：${profile.customBridgeInstruction}`
            : "";
          dynamicTurnParts.push(
            `## [本项目相关旧知（以旧带新参考）]\n${styleHint}${extraHint}\n${bridgeLines.join("\n")}`
          );
        }
      }
    }

    // Apply custom/non-default teaching style consistently even when no cards were bridged
    if (
      bridgedCards.length === 0 &&
      (profile.teachingStyle !== "bridge-first" ||
        Boolean(profile.customBridgeInstruction))
    ) {
      const styleHint = TEACHING_STYLE_INSTRUCTIONS[profile.teachingStyle];
      const extraHint = profile.customBridgeInstruction
        ? `\n附加要求：${profile.customBridgeInstruction}`
        : "";
      staticSuffixParts.push(
        `## [教学风格要求]\n${styleHint}${extraHint}`
      );
    }

    // Explicit user-attached @references to other historical Q&As (only when explicitly requested)
    if (input.explicitReferences && input.explicitReferences.length > 0) {
      const refBlocks = input.explicitReferences.map(
        (ref, idx) =>
          `[显式引用历史问答 ${idx + 1} | 来源 ${ref.sourcePath} | 段落: ${ref.blockExcerpt.slice(0, 80)}]\n${ref.snippet}`
      );
      dynamicTurnParts.push(
        `## [用户显式引用的历史问答]\n${refBlocks.join("\n\n")}`
      );
    }

    const useSeparateTurnContext = historyMessages.length > 0;
    const anchorContextMessage = useSeparateTurnContext
      ? staticSuffixParts.join("\n\n")
      : [...staticSuffixParts, ...dynamicTurnParts].join("\n\n");
    const turnContextMessage =
      useSeparateTurnContext && dynamicTurnParts.length > 0
        ? dynamicTurnParts.join("\n\n")
        : undefined;

    const prefixTokenEstimate =
      estimateTokens(STATIC_SYSTEM_PROMPT) + estimateTokens(stageContextBlock);
    const suffixTokenEstimate =
      estimateTokens(anchorContextMessage) +
      (turnContextMessage ? estimateTokens(turnContextMessage) : 0) +
      historyMessages.reduce((sum, m) => sum + estimateTokens(m.content), 0) +
      estimateTokens(input.userQuestion);

    const provenance: ContextProvenance = {
      effectiveMode,
      degradedToStage: shouldDegradeToStage,
      stageKey: effectiveStageKey,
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
      bridgedCards: bridgedCards.length > 0 ? bridgedCards : undefined,
    };

    return {
      stageKey: effectiveStageKey,
      stageHash,
      stablePrefix: {
        systemPrompt: STATIC_SYSTEM_PROMPT,
        stageContextBlock,
      },
      forkSuffix: {
        anchorContextMessage,
        historyMessages,
        turnContextMessage,
        userMessage: input.userQuestion,
      },
      provenance,
    };
  }
}

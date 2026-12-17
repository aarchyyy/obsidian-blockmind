import { App } from "obsidian";
import type {
  ContextProvenance,
  MasteryStatus,
  MemoryMode,
  ParsedBlock,
  PluginSettings,
  ProviderConfig,
  ThreadDocument,
  ThreadReference,
  ToolCallTrace,
} from "../types/models";
import { ContextAssembler } from "../memory/contextAssembler";
import { KnowledgeStore } from "../knowledge/knowledgeStore";
import { resolveProjectForPath } from "../memory/projectResolver";
import { SummaryCacheStore } from "../memory/summaryCache";
import { BM25Index } from "../retrieval/bm25Index";
import { completeTextOnce, getProviderAdapter } from "./providers";
import type { LLMLoopMessage, LLMToolCallRequest } from "./providers/types";
import { PROJECT_TOOL_DEFINITIONS, executeProjectTool } from "./tools";
import { isLocalhostBaseUrl } from "./transport";

export { isLocalhostBaseUrl };

export type MasteryCheckAction = "quiz" | "evaluate";

export interface RunThreadTurnInput {
  sourcePath: string;
  sourceContent: string;
  allBlocks: ParsedBlock[];
  targetBlock: ParsedBlock;
  existingThread?: ThreadDocument;
  userQuestion: string;
  selectedQuote?: string;
  explicitReferences?: ThreadReference[];
  memoryModeOverride?: MemoryMode;
  modelSelectionKey?: string;
  masteryAction?: MasteryCheckAction;
  signal?: AbortSignal;
  onTextDelta?: (fullText: string) => void;
  onReasoningDelta?: (fullReasoning: string) => void;
  onToolUpdate?: (traces: ToolCallTrace[]) => void;
}

export interface RunThreadTurnResult {
  content: string;
  reasoning?: string;
  modelId: string;
  toolCalls: ToolCallTrace[];
  provenance: ContextProvenance;
  suggestedMastery?: MasteryStatus;
  stageKey: string;
  stageHash: string;
}

const MASTERY_TAG_RE = /<!--\s*mastery:\s*(mastered|shaky|learning)\s*-->/i;

export function parseMasterySuggestion(rawText: string): {
  cleanedText: string;
  suggestedMastery?: MasteryStatus;
} {
  const match = rawText.match(MASTERY_TAG_RE);
  if (!match) {
    return { cleanedText: rawText.trim() };
  }
  const status = match[1].toLowerCase() as MasteryStatus;
  const cleanedText = rawText.replace(MASTERY_TAG_RE, "").trim();
  return { cleanedText, suggestedMastery: status };
}

export function validateProviderCredentials(provider: ProviderConfig): void {
  if (!provider.apiKey.trim() && !isLocalhostBaseUrl(provider.baseUrl)) {
    throw new Error(
      `尚未为「${provider.name}」配置 API Key，请先在插件设置中填写密钥后再提问。`
    );
  }
}

export function resolveProviderAndModel(
  settings: PluginSettings,
  overrideKey?: string,
  preferSummary = false
): { provider: ProviderConfig; model: string; modelKey: string } {
  const baseSelection = preferSummary
    ? settings.summaryModel
    : settings.chatModel;

  let providerId = baseSelection.providerId;
  let model = baseSelection.model;

  if (overrideKey && overrideKey.includes("::")) {
    const [pId, ...mParts] = overrideKey.split("::");
    const mName = mParts.join("::");
    if (pId && mName) {
      providerId = pId;
      model = mName;
    }
  }

  const matchedProvider = settings.providers.find((p) => p.id === providerId);
  const provider = matchedProvider || settings.providers[0];
  if (!provider) {
    throw new Error("未配置任何 AI 模型提供商，请先在插件设置中添加 Provider。");
  }
  const resolvedModel =
    (matchedProvider ? model : provider.models[0]) || provider.models[0] || "";
  if (!resolvedModel) {
    throw new Error(`Provider "${provider.name}" 未配置可用模型名称。`);
  }
  return {
    provider,
    model: resolvedModel,
    modelKey: `${provider.id}::${resolvedModel}`,
  };
}

/**
 * Orchestrates Stage-Fork context assembly, multi-provider streaming, bounded
 * read-only project tool calling, mastery quiz/evaluation, and rolling compaction.
 */
export class ChatOrchestrator {
  constructor(
    private app: App,
    private contextAssembler: ContextAssembler,
    private bm25: BM25Index,
    private summaryCache: SummaryCacheStore,
    private getSettings: () => PluginSettings,
    private knowledgeStore?: KnowledgeStore
  ) {}

  preflightCheck(modelOverrideKey?: string): void {
    const settings = this.getSettings();
    const { provider } = resolveProviderAndModel(
      settings,
      modelOverrideKey,
      false
    );
    validateProviderCredentials(provider);
  }

  async runTurn(input: RunThreadTurnInput): Promise<RunThreadTurnResult> {
    const settings = this.getSettings();
    const { provider, model, modelKey } = resolveProviderAndModel(
      settings,
      input.modelSelectionKey || input.existingThread?.modelOverride,
      false
    );
    validateProviderCredentials(provider);
    const project = resolveProjectForPath(input.sourcePath, settings);

    let effectivePrompt = input.userQuestion;
    if (input.masteryAction === "quiz") {
      effectivePrompt = [
        "【学习掌握度检测 — 出题阶段】",
        "请针对当前锚定段落（结合项目上下文），出 1 到 2 个直击核心机制、边界条件或关键因果的检测问题，考验我是否真正理解而非死记硬背。",
        "要求：先不要直接剧透答案，问题简明扼要。",
      ].join("\n");
    } else if (input.masteryAction === "evaluate") {
      effectivePrompt = [
        "【学习掌握度检测 — 评估阶段】",
        `用户回答：\n${input.userQuestion}`,
        "",
        "请你：",
        "1. 精准点评回答中理解到位的地方与存在偏差/遗漏的关键点；",
        "2. 如有必要，给出简洁清晰的补全解释；",
        "3. 在回复最末尾单独附带一行隐藏评估标签（三选一）：`<!-- mastery: mastered -->`（完全掌握）、`<!-- mastery: shaky -->`（一知半解/核心有偏）或 `<!-- mastery: learning -->`（尚需消化）。",
      ].join("\n");
    }

    const assembled = await this.contextAssembler.assemble({
      sourcePath: input.sourcePath,
      sourceContent: input.sourceContent,
      allBlocks: input.allBlocks,
      targetBlock: input.targetBlock,
      existingThread: input.existingThread,
      userQuestion: effectivePrompt,
      retrievalQuery: input.userQuestion,
      selectedQuote: input.selectedQuote,
      explicitReferences: input.explicitReferences,
      memoryModeOverride: input.memoryModeOverride,
      signal: input.signal,
    });

    const adapter = getProviderAdapter(provider.kind);
    const rawLoopMessages: LLMLoopMessage[] = [
      { role: "user", content: assembled.forkSuffix.anchorContextMessage },
      {
        role: "assistant",
        content: "已定位到当前段落上下文，正在结合项目记忆为你解答。",
      },
      ...assembled.forkSuffix.historyMessages,
    ];
    if (assembled.forkSuffix.turnContextMessage) {
      rawLoopMessages.push({
        role: "user",
        content: assembled.forkSuffix.turnContextMessage,
      });
    }
    rawLoopMessages.push({
      role: "user",
      content: assembled.forkSuffix.userMessage,
    });

    // Collapse any accidental consecutive same-role messages (e.g. unanswered prior user error)
    const loopMessages: LLMLoopMessage[] = [];
    for (const msg of rawLoopMessages) {
      const prev = loopMessages[loopMessages.length - 1];
      if (prev && prev.role === "user" && msg.role === "user") {
        prev.content = `${prev.content}\n\n${msg.content}`;
      } else {
        loopMessages.push(msg);
      }
    }

    const useTools = settings.enableTools && provider.supportsTools;
    const hasKnowledgeCards =
      Boolean(this.knowledgeStore) &&
      this.knowledgeStore!.getCardsForProject(project.id).length > 0 &&
      input.existingThread?.bridgeEnabled !== false;
    const isSectionOnly = assembled.provenance.effectiveMode === "section";
    const activeTools = useTools
      ? PROJECT_TOOL_DEFINITIONS.filter((t) => {
          if (
            isSectionOnly &&
            (t.name === "list_project_files" ||
              t.name === "search_project_notes" ||
              t.name === "read_note_section")
          ) {
            return false;
          }
          if (
            !hasKnowledgeCards &&
            (t.name === "recall_prior_qa" || t.name === "trace_concept_chain")
          ) {
            return false;
          }
          return true;
        })
      : [];

    const maxRounds = Math.max(1, Math.min(8, settings.maxToolRounds || 4));

    let finalContent = "";
    let finalReasoning = "";
    const allToolTraces: ToolCallTrace[] = [];
    const seenToolCallIds = new Set<string>();
    const toolSourcesSet = new Set<string>();

    let totalPromptTokens = 0;
    let totalCompletionTokens = 0;
    let totalCacheReadTokens = 0;
    let totalCacheCreationTokens = 0;

    for (let round = 0; round <= maxRounds; round++) {
      if (input.signal?.aborted) {
        const abortErr = new Error("Aborted");
        abortErr.name = "AbortError";
        throw abortErr;
      }

      const allowToolsThisRound = activeTools.length > 0 && round < maxRounds;
      const includeToolsSchema = activeTools.length > 0;
      let roundText = "";
      let roundReasoning = "";
      const roundToolCalls: LLMToolCallRequest[] = [];
      let roundPromptTokens = 0;
      let roundCompletionTokens = 0;
      let roundCacheReadTokens = 0;
      let roundCacheCreationTokens = 0;

      await adapter.streamChat(
        {
          provider,
          model,
          stablePrefix: assembled.stablePrefix,
          messages: loopMessages,
          tools: includeToolsSchema ? activeTools : undefined,
          toolChoice:
            includeToolsSchema && !allowToolsThisRound ? "none" : undefined,
          signal: input.signal,
        },
        (ev) => {
          if (ev.type === "text-delta") {
            roundText += ev.delta;
            input.onTextDelta?.(
              finalContent ? `${finalContent}\n\n${roundText}` : roundText
            );
          } else if (ev.type === "reasoning-delta") {
            roundReasoning += ev.delta;
            input.onReasoningDelta?.(
              finalReasoning
                ? `${finalReasoning}\n${roundReasoning}`
                : roundReasoning
            );
          } else if (ev.type === "tool-call") {
            let uniqueId = ev.toolCall.id || `tc_${round}_${roundToolCalls.length}`;
            while (seenToolCallIds.has(uniqueId)) {
              uniqueId = `${uniqueId}_r${round}`;
            }
            seenToolCallIds.add(uniqueId);
            roundToolCalls.push({ ...ev.toolCall, id: uniqueId });
          } else if (ev.type === "usage") {
            if (typeof ev.usage.promptTokens === "number") {
              roundPromptTokens = Math.max(roundPromptTokens, ev.usage.promptTokens);
            }
            if (typeof ev.usage.completionTokens === "number") {
              roundCompletionTokens = Math.max(
                roundCompletionTokens,
                ev.usage.completionTokens
              );
            }
            if (typeof ev.usage.cacheReadTokens === "number") {
              roundCacheReadTokens = Math.max(
                roundCacheReadTokens,
                ev.usage.cacheReadTokens
              );
            }
            if (typeof ev.usage.cacheCreationTokens === "number") {
              roundCacheCreationTokens = Math.max(
                roundCacheCreationTokens,
                ev.usage.cacheCreationTokens
              );
            }
          }
        }
      );

      totalPromptTokens += roundPromptTokens;
      totalCompletionTokens += roundCompletionTokens;
      totalCacheReadTokens += roundCacheReadTokens;
      totalCacheCreationTokens += roundCacheCreationTokens;

      if (roundReasoning) {
        finalReasoning = finalReasoning
          ? `${finalReasoning}\n${roundReasoning}`
          : roundReasoning;
      }

      if (roundToolCalls.length === 0 || !allowToolsThisRound) {
        finalContent = finalContent
          ? `${finalContent}\n\n${roundText}`
          : roundText;
        break;
      }

      // Append assistant tool call request + execute read-only tools
      if (roundText.trim()) {
        finalContent = finalContent
          ? `${finalContent}\n\n${roundText}`
          : roundText;
      }
      loopMessages.push({
        role: "assistant",
        content: roundText,
        reasoningContent: roundReasoning || undefined,
        toolCalls: roundToolCalls,
      });

      for (const tc of roundToolCalls) {
        const execResult = await executeProjectTool(tc.name, tc.arguments, {
          app: this.app,
          bm25: this.bm25,
          summaryCache: this.summaryCache,
          project,
          settings,
          knowledgeStore: this.knowledgeStore,
        });
        for (const src of execResult.sourcePaths) {
          toolSourcesSet.add(src);
        }
        allToolTraces.push({
          id: tc.id,
          name: tc.name,
          args: tc.arguments,
          summary: execResult.summary,
          pruned: true,
        });
        loopMessages.push({
          role: "tool",
          toolCallId: tc.id,
          name: tc.name,
          content: execResult.rawResult,
        });
      }

      input.onToolUpdate?.(allToolTraces.slice());
    }

    const provenance: ContextProvenance = {
      ...assembled.provenance,
      toolSources: Array.from(toolSourcesSet),
      promptTokens: totalPromptTokens || undefined,
      completionTokens: totalCompletionTokens || undefined,
      cacheReadTokens: totalCacheReadTokens || undefined,
      cacheCreationTokens: totalCacheCreationTokens || undefined,
    };

    const parsedMastery =
      input.masteryAction === "evaluate"
        ? parseMasterySuggestion(finalContent)
        : { cleanedText: finalContent.trim(), suggestedMastery: undefined };

    return {
      content: parsedMastery.cleanedText,
      reasoning: finalReasoning.trim() || undefined,
      modelId: modelKey,
      toolCalls: allToolTraces,
      provenance,
      suggestedMastery: parsedMastery.suggestedMastery,
      stageKey: assembled.stageKey,
      stageHash: assembled.stageHash,
    };
  }

  /**
   * Compresses older messages of a long per-block thread into `rollingSummary`
   * without deleting any full messages from the Markdown sidecar file.
   */
  async compactThread(
    thread: ThreadDocument,
    signal?: AbortSignal
  ): Promise<{ upToMessageId: string; text: string; updatedAt: string }> {
    const settings = this.getSettings();
    const { provider, model } = resolveProviderAndModel(
      settings,
      undefined,
      true
    );
    validateProviderCredentials(provider);

    const cutoffIdx = Math.max(0, thread.messages.length - 4);
    const prevUpToIdx = thread.rollingSummary?.upToMessageId
      ? thread.messages.findIndex(
          (m) => m.id === thread.rollingSummary?.upToMessageId
        )
      : -1;
    const incrementalStart = prevUpToIdx >= 0 ? prevUpToIdx + 1 : 0;
    const targetMsgs = thread.messages.slice(incrementalStart, cutoffIdx);
    if (targetMsgs.length === 0) {
      throw new Error(
        prevUpToIdx >= 0
          ? "已处于最新压缩状态，无需重复压缩。"
          : "当前对话轮数较少，无需压缩。"
      );
    }

    const transcript = targetMsgs
      .map(
        (m) =>
          `${m.role === "user" ? "用户" : "AI"}: ${m.content.slice(0, 1200)}`
      )
      .join("\n\n");

    const prevSummary = thread.rollingSummary?.text
      ? `已有前期摘要：\n${thread.rollingSummary.text}\n\n`
      : "";

    const summaryText = await completeTextOnce(
      provider,
      model,
      "你是技术学习对话压缩助手。请将以下围绕同一笔记段落的讨论浓缩成 180-300 字的结构化要点（保留关键公式、结论、已澄清的误区与未决疑问），供后续轮次延续使用。",
      `${prevSummary}锚定段落: ${thread.blockExcerpt}\n\n新增待合并对话:\n${transcript}`,
      signal
    );

    const lastMsg = targetMsgs[targetMsgs.length - 1];
    return {
      upToMessageId: lastMsg.id,
      text: summaryText.trim(),
      updatedAt: new Date().toISOString(),
    };
  }
}

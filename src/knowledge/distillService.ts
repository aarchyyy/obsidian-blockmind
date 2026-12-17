import { App } from "obsidian";
import { resolveProjectForPath } from "../memory/projectResolver";
import { extractExactIdentifiers } from "../retrieval/tokenizer";
import type {
  BridgedCardSummary,
  CardLinkRelation,
  KnowledgeCard,
  KnowledgeCardLink,
  PluginSettings,
  ProjectLearningProfile,
  ProjectScope,
  ThreadDocument,
} from "../types/models";
import { deriveCardIdForThread } from "../utils/id";
import { computeCardContentHash } from "./cardFormat";
import { KnowledgeStore } from "./knowledgeStore";
import { readProjectLearningProfile } from "./profileResolver";

export type DistillLlmRunner = (
  systemPrompt: string,
  userPrompt: string,
  signal?: AbortSignal,
  maxTokens?: number
) => Promise<string>;

export type ComputeEmbeddingFn = (
  text: string,
  profile: ProjectLearningProfile,
  signal?: AbortSignal
) => Promise<{ modelKey: string; vector: Float32Array } | null>;

const DISTILL_SYSTEM_PROMPT = [
  "你是学习知识蒸馏器。将问答增量提炼为极精简、高信息密度的结构化 JSON 知识卡，严禁输出 JSON 以外的文字。",
  '格式: {"coreQuestion":"一句话核心问题(<=50字)","conciseAnswer":"精炼核心结论与关键机制(<=180字)","concepts":["精确术语或代码符号(1-6个)"],"misconceptions":["易错点或理解盲区(0-3条)"],"links":[{"targetCardId":"仅从候选ID选取","relation":"prerequisite|extends|contrasts|applies","reason":"<=20字"}]}',
].join("\n");

const VALID_RELATIONS = new Set<CardLinkRelation>([
  "prerequisite",
  "extends",
  "contrasts",
  "applies",
]);

interface RawDistillPayload {
  coreQuestion?: string;
  conciseAnswer?: string;
  concepts?: unknown[];
  misconceptions?: unknown[];
  links?: Array<{
    targetCardId?: string;
    relation?: CardLinkRelation;
    reason?: string;
  }>;
}

function parseDistillJson(rawText: string): RawDistillPayload | null {
  const cleaned = rawText
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  const slice = cleaned.slice(start, end + 1);
  try {
    return JSON.parse(slice) as RawDistillPayload;
  } catch {
    // Repair unescaped LaTeX backslashes (e.g., \frac, \text, \alpha, \nabla)
    const repaired = slice.replace(
      /\\(?!["\\/]|u[0-9a-fA-F]{4}|[nrtbf](?![a-zA-Z]))/g,
      "\\\\"
    );
    try {
      return JSON.parse(repaired) as RawDistillPayload;
    } catch {
      return null;
    }
  }
}

function isTrivialThread(thread: ThreadDocument): boolean {
  const hasUser = thread.messages.some((m) => m.role === "user");
  const lastAssistant = [...thread.messages]
    .reverse()
    .find((m) => m.role === "assistant");
  if (!hasUser || !lastAssistant) return true;
  const txt = lastAssistant.content.trim();
  if (txt.length < 40) return true;
  if (txt === "(无输出)" || txt.endsWith("*(已手动停止生成)*")) return true;
  return false;
}

function extractDeltaTranscript(
  thread: ThreadDocument,
  fromIdx: number,
  maxChars = 1800
): string {
  const start = Math.max(0, Math.min(fromIdx, thread.messages.length));
  const slice = thread.messages.slice(start);
  const picked =
    slice.length > 0
      ? slice
      : [
          thread.messages[0],
          ...thread.messages.slice(-2),
        ].filter(Boolean);

  const lines: string[] = [];
  let len = 0;
  for (const m of picked) {
    const label = m.role === "user" ? "问" : "答";
    const chunk = `${label}: ${m.content.trim().slice(0, 700)}`;
    if (len + chunk.length > maxChars && lines.length > 0) break;
    lines.push(chunk);
    len += chunk.length;
  }
  return lines.join("\n\n").slice(0, maxChars);
}

/**
 * Silently distills per-block conversations into incremental Markdown+SQLite
 * knowledge cards with debounce coalescing, zero chat latency impact, and
 * strict token budgets.
 */
export class DistillService {
  private debounceTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private inFlight = new Set<string>();
  private inFlightAbortControllers = new Map<string, AbortController>();
  private queuedAfterFlight = new Map<
    string,
    { thread: ThreadDocument; bridgedCards?: BridgedCardSummary[] }
  >();
  private disposed = false;

  constructor(
    private app: App,
    private knowledgeStore: KnowledgeStore,
    private getSettings: () => PluginSettings,
    private runDistillLlm: DistillLlmRunner,
    private canCallLlm: () => boolean,
    private computeEmbedding?: ComputeEmbeddingFn
  ) {}

  dispose(): void {
    this.disposed = true;
    for (const timer of this.debounceTimers.values()) {
      clearTimeout(timer);
    }
    this.debounceTimers.clear();
    this.queuedAfterFlight.clear();
    for (const ctrl of this.inFlightAbortControllers.values()) {
      ctrl.abort();
    }
    this.inFlightAbortControllers.clear();
  }

  cancelThread(threadId: string): void {
    const timer = this.debounceTimers.get(threadId);
    if (timer) {
      clearTimeout(timer);
      this.debounceTimers.delete(threadId);
    }
    this.queuedAfterFlight.delete(threadId);
    this.inFlightAbortControllers.get(threadId)?.abort();
  }

  scheduleDistillThread(
    thread: ThreadDocument,
    bridgedCards?: BridgedCardSummary[]
  ): void {
    if (this.disposed || !this.canCallLlm() || isTrivialThread(thread)) return;

    const existingTimer = this.debounceTimers.get(thread.threadId);
    if (existingTimer) {
      clearTimeout(existingTimer);
    }

    const timer = setTimeout(() => {
      this.debounceTimers.delete(thread.threadId);
      if (!this.disposed) {
        void this.runBackgroundDistill(thread, bridgedCards);
      }
    }, 4000);
    this.debounceTimers.set(thread.threadId, timer);
  }

  private async runBackgroundDistill(
    thread: ThreadDocument,
    bridgedCards?: BridgedCardSummary[]
  ): Promise<void> {
    if (this.disposed) return;
    const settings = this.getSettings();
    const project = resolveProjectForPath(thread.sourcePath, settings);
    const profile = await readProjectLearningProfile(this.app, project, settings);
    if (this.disposed || !profile.enableAutoDistill || !this.canCallLlm()) {
      return;
    }

    if (this.inFlight.has(thread.threadId)) {
      this.queuedAfterFlight.set(thread.threadId, { thread, bridgedCards });
      return;
    }

    await this.distillThreadNow(thread, {
      bridgedCards,
      allowExtractiveFallback: false,
    });
  }

  async distillThreadNow(
    thread: ThreadDocument,
    opts?: {
      bridgedCards?: BridgedCardSummary[];
      allowExtractiveFallback?: boolean;
      awaitEmbedding?: boolean;
      force?: boolean;
      signal?: AbortSignal;
    }
  ): Promise<KnowledgeCard | null> {
    if (this.disposed || thread.messages.length === 0) return null;
    const msgCountSnapshot = thread.messages.length;
    const existing = this.knowledgeStore.getCardByThreadId(thread.threadId);
    if (
      !opts?.force &&
      existing &&
      existing.distilledMsgCount === msgCountSnapshot
    ) {
      return existing;
    }

    if (this.inFlight.has(thread.threadId)) {
      return existing ?? null;
    }

    const localAbort = new AbortController();
    const onParentAbort = () => localAbort.abort();
    if (opts?.signal) {
      if (opts.signal.aborted) return existing ?? null;
      opts.signal.addEventListener("abort", onParentAbort, { once: true });
    }
    this.inFlightAbortControllers.set(thread.threadId, localAbort);
    this.inFlight.add(thread.threadId);
    try {
      const settings = this.getSettings();
      const project = resolveProjectForPath(thread.sourcePath, settings);
      const profile = await readProjectLearningProfile(
        this.app,
        project,
        settings
      );

      const cardId = existing?.cardId || deriveCardIdForThread(thread.threadId);
      const projectCards = this.knowledgeStore.getCardsForProject(project.id);
      const validCardIds = new Set(projectCards.map((c) => c.cardId));
      validCardIds.delete(cardId);

      // Build compact Top-8 candidate list for relation linking
      const candidateList: Array<{ cardId: string; coreQuestion: string }> = [];
      const seenCand = new Set<string>();
      for (const b of opts?.bridgedCards ?? []) {
        if (validCardIds.has(b.cardId) && !seenCand.has(b.cardId)) {
          seenCand.add(b.cardId);
          candidateList.push({
            cardId: b.cardId,
            coreQuestion: b.coreQuestion,
          });
        }
      }
      const querySeed = `${thread.blockExcerpt} ${thread.messages[0]?.content || ""}`;
      const recalled = this.knowledgeStore.searchHybrid({
        projectId: project.id,
        query: querySeed,
        topK: 8,
        minScore: 0.005,
        weakCardBoost: 1.0,
        excludeThreadId: thread.threadId,
      });
      for (const hit of recalled) {
        if (!seenCand.has(hit.card.cardId) && validCardIds.has(hit.card.cardId)) {
          seenCand.add(hit.card.cardId);
          candidateList.push({
            cardId: hit.card.cardId,
            coreQuestion: hit.card.coreQuestion,
          });
          if (candidateList.length >= 8) break;
        }
      }

      const deltaTranscript = extractDeltaTranscript(
        thread,
        existing?.distilledMsgCount ?? 0,
        1800
      );

      let parsed: RawDistillPayload | null = null;
      if (this.canCallLlm()) {
        const promptParts: string[] = [
          `蒸馏侧重点: ${profile.distillFocus}`,
          `锚定原文(${thread.headingPath.join(" > ") || "正文"}): ${thread.blockExcerpt.slice(0, 220)}`,
        ];
        if (existing) {
          promptParts.push(
            `已有知识卡(增量合并):\n${JSON.stringify({
              coreQuestion: existing.coreQuestion,
              conciseAnswer: existing.conciseAnswer,
              concepts: existing.concepts,
              misconceptions: existing.misconceptions,
            })}`
          );
        }
        promptParts.push(`新增对话片段:\n${deltaTranscript}`);
        if (candidateList.length > 0) {
          promptParts.push(
            `同项目候选关联旧卡:\n${candidateList
              .map((c) => `- ${c.cardId} | ${c.coreQuestion}`)
              .join("\n")}`
          );
        }

        try {
          const rawOut = await this.runDistillLlm(
            DISTILL_SYSTEM_PROMPT,
            promptParts.join("\n\n"),
            localAbort.signal,
            960
          );
          parsed = parseDistillJson(rawOut);
        } catch {
          parsed = null;
        }
      }

      if (this.disposed || localAbort.signal.aborted) {
        return existing ?? null;
      }

      if (!parsed && !opts?.allowExtractiveFallback) {
        return existing ?? null;
      }

      const firstUser =
        thread.messages.find((m) => m.role === "user")?.content.trim() || "";
      const lastAssistant =
        [...thread.messages].reverse().find((m) => m.role === "assistant")
          ?.content.trim() || "";

      const coreQuestion =
        parsed?.coreQuestion?.trim() ||
        existing?.coreQuestion ||
        firstUser.replace(/\s+/g, " ").slice(0, 120) ||
        thread.blockExcerpt.slice(0, 100);

      const conciseAnswer =
        parsed?.conciseAnswer?.trim() ||
        existing?.conciseAnswer ||
        lastAssistant.replace(/\s+/g, " ").slice(0, 260);

      if (!coreQuestion || !conciseAnswer) return existing ?? null;

      const concepts =
        Array.isArray(parsed?.concepts) && parsed.concepts.length > 0
          ? Array.from(
              new Set(
                parsed.concepts
                  .map((c) => String(c).trim())
                  .filter(Boolean)
              )
            ).slice(0, 8)
          : existing?.concepts && existing.concepts.length > 0
            ? existing.concepts
            : extractExactIdentifiers(
                `${thread.blockExcerpt} ${coreQuestion} ${conciseAnswer}`
              ).slice(0, 6);

      const misconceptions = Array.isArray(parsed?.misconceptions)
        ? parsed.misconceptions
            .map((m) => String(m).trim())
            .filter(Boolean)
            .slice(0, 4)
        : existing?.misconceptions ?? [];

      const linkMap = new Map<string, KnowledgeCardLink>();
      for (const prevLink of existing?.links ?? []) {
        if (validCardIds.has(prevLink.targetCardId)) {
          linkMap.set(prevLink.targetCardId, prevLink);
        }
      }
      for (const rawLink of parsed?.links ?? []) {
        if (!rawLink?.targetCardId) continue;
        const tid = rawLink.targetCardId.trim();
        if (!validCardIds.has(tid)) continue;
        const rel =
          rawLink.relation && VALID_RELATIONS.has(rawLink.relation)
            ? rawLink.relation
            : "extends";
        linkMap.set(tid, {
          targetCardId: tid,
          relation: rel,
          reason: rawLink.reason?.trim().slice(0, 40) || undefined,
        });
      }

      const now = new Date().toISOString();
      const card: KnowledgeCard = {
        schema: "blockmind-card/v1",
        cardId,
        projectId: project.id,
        threadId: thread.threadId,
        sourcePath: thread.sourcePath,
        blockId: thread.blockId,
        headingPath: thread.headingPath.slice(),
        coreQuestion,
        conciseAnswer,
        concepts,
        misconceptions,
        links: Array.from(linkMap.values()).slice(0, 5),
        mastery: thread.mastery,
        origin: "obsidian",
        distilledMsgCount: msgCountSnapshot,
        contentHash: "",
        createdAt: existing?.createdAt || now,
        updatedAt: now,
      };
      card.contentHash = computeCardContentHash(card);

      if (this.disposed || localAbort.signal.aborted) {
        return existing ?? null;
      }
      await this.knowledgeStore.saveCard(card);

      if (profile.embedding?.enabled && this.computeEmbedding) {
        const cachedVec = this.knowledgeStore.getVectorEntry(card.cardId);
        const targetModelKey = `${profile.embedding.providerId}::${profile.embedding.model}`;
        if (
          !cachedVec ||
          cachedVec.contentHash !== card.contentHash ||
          cachedVec.modelKey !== targetModelKey
        ) {
          const embedText = `${card.coreQuestion}\n${card.conciseAnswer}\n${card.concepts.join(" ")}`;
          const embedTask = this.computeEmbedding(
            embedText,
            profile,
            localAbort.signal
          )
            .then((res) => {
              if (res && !this.disposed && !localAbort.signal.aborted) {
                this.knowledgeStore.setVector(
                  card.cardId,
                  res.modelKey,
                  card.contentHash,
                  res.vector
                );
              }
            })
            .catch(() => {});
          if (opts?.awaitEmbedding) {
            await embedTask;
          }
        }
      }

      return card;
    } finally {
      if (opts?.signal) {
        opts.signal.removeEventListener("abort", onParentAbort);
      }
      this.inFlightAbortControllers.delete(thread.threadId);
      this.inFlight.delete(thread.threadId);
      const pending = this.queuedAfterFlight.get(thread.threadId);
      if (pending && !this.disposed) {
        this.queuedAfterFlight.delete(thread.threadId);
        void this.runBackgroundDistill(pending.thread, pending.bridgedCards);
      } else {
        this.queuedAfterFlight.delete(thread.threadId);
      }
    }
  }

  async backfillProjectThreads(
    project: ProjectScope,
    threads: ThreadDocument[],
    onProgress?: (done: number, total: number) => void,
    signal?: AbortSignal
  ): Promise<{ processed: number; createdOrUpdated: number }> {
    const candidates = threads.filter((t) => {
      if (t.projectId !== project.id) return false;
      if (isTrivialThread(t)) return false;
      const existing = this.knowledgeStore.getCardByThreadId(t.threadId);
      return !existing || existing.distilledMsgCount < t.messages.length;
    });

    const total = candidates.length;
    let done = 0;
    let createdOrUpdated = 0;
    const queue = candidates.slice();

    const worker = async () => {
      while (queue.length > 0) {
        if (this.disposed || signal?.aborted) return;
        const next = queue.shift();
        if (!next) return;
        const saved = await this.distillThreadNow(next, {
          allowExtractiveFallback: true,
          awaitEmbedding: true,
          signal,
        });
        if (saved) createdOrUpdated++;
        done++;
        onProgress?.(done, total);
      }
    };

    await Promise.all([worker(), worker()]);
    await this.knowledgeStore.flush();
    return { processed: done, createdOrUpdated };
  }
}

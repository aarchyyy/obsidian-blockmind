import { App, TFile, TFolder } from "obsidian";
import { KNOWLEDGE_SUBFOLDER } from "../knowledge/cardFormat";
import type {
  BlockType,
  ContextProvenance,
  ForkSource,
  MasteryStatus,
  MemoryMode,
  PluginSettings,
  ThreadDocument,
  ThreadMessage,
  ThreadReference,
  ToolCallTrace,
} from "../types/models";
import { advanceFenceState, FenceState } from "../utils/markdownFence";
import {
  dirnamePosix,
  joinPosix,
  normalizeVaultPath,
  sanitizeFileSegment,
  stemPosix,
} from "../utils/paths";

const MSG_MARKER_RE = /^<!-- blockmind:msg (\{.*\}) -->$/;
const META_MARKER_RE = /^<!-- blockmind:meta (\{.*\}) -->$/;
const REASONING_START_RE = /^<!-- blockmind:reasoning:start -->$/;
const REASONING_END_RE = /^<!-- blockmind:reasoning:end -->$/;
const MSG_HEADING_RE = /^###\s+(?:🙋|🤖)/;

function safeCommentJson(value: unknown): string {
  return JSON.stringify(value).replace(/-->/g, "--\\u003e");
}

function yamlString(value: string): string {
  return JSON.stringify(value);
}

/**
 * Serializes a ThreadDocument into a human-readable, Obsidian-searchable Markdown
 * sidecar document with lossless structured metadata.
 */
export function serializeThreadToMarkdown(thread: ThreadDocument): string {
  const fm: string[] = [
    "---",
    `schema: ${yamlString(thread.schema)}`,
    `thread_id: ${yamlString(thread.threadId)}`,
    `block_id: ${yamlString(thread.blockId)}`,
    `source_path: ${yamlString(thread.sourcePath)}`,
    `project_id: ${yamlString(thread.projectId)}`,
    `heading_path: ${JSON.stringify(thread.headingPath)}`,
    `block_type: ${yamlString(thread.blockType)}`,
    `block_excerpt: ${yamlString(thread.blockExcerpt)}`,
    `block_hash: ${yamlString(thread.blockHash)}`,
    `block_fingerprint: ${yamlString(thread.blockFingerprint)}`,
    `memory_mode: ${yamlString(thread.memoryMode)}`,
    `mastery: ${yamlString(thread.mastery)}`,
    `starred: ${thread.starred ? "true" : "false"}`,
  ];

  if (thread.modelOverride) {
    fm.push(`model_override: ${yamlString(thread.modelOverride)}`);
  }
  if (typeof thread.bridgeEnabled === "boolean") {
    fm.push(`bridge_enabled: ${thread.bridgeEnabled ? "true" : "false"}`);
  }
  if (thread.forkSource) {
    fm.push(`fork_source: ${JSON.stringify(thread.forkSource)}`);
  }
  if (thread.rollingSummary) {
    fm.push(`rolling_summary: ${JSON.stringify(thread.rollingSummary)}`);
  }
  fm.push(`created_at: ${yamlString(thread.createdAt)}`);
  fm.push(`updated_at: ${yamlString(thread.updatedAt)}`);
  fm.push("---");

  const lines: string[] = [
    ...fm,
    "",
    `> [!quote] 锚定原文 (${thread.sourcePath}#^${thread.blockId})`,
  ];
  for (const excerptLine of thread.blockExcerpt.split(/\r?\n/)) {
    lines.push(`> ${excerptLine}`);
  }
  lines.push("");

  for (const msg of thread.messages) {
    const msgHeaderMeta = {
      id: msg.id,
      role: msg.role,
      ts: msg.createdAt,
      modelId: msg.modelId,
      starred: msg.starred || undefined,
      isMasteryCheck: msg.isMasteryCheck || undefined,
      masteryAction: msg.masteryAction,
      suggestedMastery: msg.suggestedMastery,
    };
    lines.push(`<!-- blockmind:msg ${safeCommentJson(msgHeaderMeta)} -->`);
    lines.push(msg.role === "user" ? "### 🙋 提问" : "### 🤖 回答");

    if (
      msg.quote ||
      (msg.references && msg.references.length > 0) ||
      (msg.toolCalls && msg.toolCalls.length > 0) ||
      msg.provenance
    ) {
      const extraMeta = {
        quote: msg.quote,
        references: msg.references,
        toolCalls: msg.toolCalls,
        provenance: msg.provenance,
      };
      lines.push(`<!-- blockmind:meta ${safeCommentJson(extraMeta)} -->`);
    }

    if (msg.quote) {
      for (const qLine of msg.quote.split(/\r?\n/)) {
        lines.push(`> 划词引用: ${qLine}`);
      }
      lines.push("");
    }

    if (msg.reasoning) {
      lines.push("<details>");
      lines.push("<summary>💭 思考过程</summary>");
      lines.push("");
      lines.push("<!-- blockmind:reasoning:start -->");
      lines.push(msg.reasoning);
      lines.push("<!-- blockmind:reasoning:end -->");
      lines.push("");
      lines.push("</details>");
      lines.push("");
    }

    lines.push(msg.content.trimEnd());
    lines.push("");
  }

  return lines.join("\n").trimEnd() + "\n";
}

function parseFrontmatterScalar(rawVal: string): unknown {
  const trimmed = rawVal.trim();
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("[") && trimmed.endsWith("]")) ||
    (trimmed.startsWith("{") && trimmed.endsWith("}"))
  ) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return trimmed.slice(1, -1);
    }
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1).replace(/''/g, "'");
  }
  return trimmed;
}

/**
 * Parses a Markdown sidecar file back into a ThreadDocument.
 */
export function parseThreadFromMarkdown(raw: string): ThreadDocument | null {
  const lines = raw.split(/\r?\n/);
  if (lines.length < 3 || lines[0].trim() !== "---") {
    return null;
  }

  let fmEnd = -1;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i].trim() === "---") {
      fmEnd = i;
      break;
    }
  }
  if (fmEnd < 0) return null;

  const meta: Record<string, unknown> = {};
  for (let i = 1; i < fmEnd; i++) {
    const line = lines[i];
    const colonIdx = line.indexOf(":");
    if (colonIdx <= 0) continue;
    const key = line.slice(0, colonIdx).trim();
    const val = line.slice(colonIdx + 1);
    meta[key] = parseFrontmatterScalar(val);
  }

  if (meta.schema !== "blockmind-thread/v1") {
    return null;
  }

  const messages: ThreadMessage[] = [];
  let i = fmEnd + 1;

  interface ParsedMsgHeader {
    id: string;
    role: "user" | "assistant";
    ts: string;
    modelId?: string;
    starred?: boolean;
    isMasteryCheck?: boolean;
    masteryAction?: "quiz" | "evaluate";
    suggestedMastery?: MasteryStatus;
  }

  interface MessageDraft {
    id: string;
    role: "user" | "assistant";
    createdAt: string;
    modelId?: string;
    starred?: boolean;
    isMasteryCheck?: boolean;
    masteryAction?: "quiz" | "evaluate";
    suggestedMastery?: MasteryStatus;
    quote?: string;
    references?: ThreadReference[];
    toolCalls?: ToolCallTrace[];
    provenance?: ContextProvenance;
    reasoningLines: string[];
    contentLines: string[];
    skippedHeading: boolean;
    hasMetaQuote: boolean;
  }

  const tryParseMsgHeader = (rawJson: string): ParsedMsgHeader | null => {
    try {
      const parsed = JSON.parse(rawJson) as Partial<ParsedMsgHeader>;
      if (
        parsed &&
        typeof parsed === "object" &&
        typeof parsed.id === "string" &&
        (parsed.role === "user" || parsed.role === "assistant") &&
        typeof parsed.ts === "string"
      ) {
        return parsed as ParsedMsgHeader;
      }
    } catch {
      // Ignore malformed JSON marker
    }
    return null;
  };

  const tryParseAuthoritativeMsgMarker = (
    idx: number
  ): ParsedMsgHeader | null => {
    const m = lines[idx]?.match(MSG_MARKER_RE);
    if (!m) return null;
    if (idx + 1 >= lines.length || !MSG_HEADING_RE.test(lines[idx + 1])) {
      return null;
    }
    return tryParseMsgHeader(m[1]);
  };

  let current: MessageDraft | null = null;
  let fence: FenceState | null = null;
  let inReasoning = false;
  let inDetails = false;

  const startDraft = (parsed: ParsedMsgHeader): MessageDraft => ({
    id: parsed.id,
    role: parsed.role,
    createdAt: parsed.ts,
    modelId: parsed.modelId,
    starred: parsed.starred,
    isMasteryCheck: parsed.isMasteryCheck,
    masteryAction: parsed.masteryAction,
    suggestedMastery: parsed.suggestedMastery,
    reasoningLines: [],
    contentLines: [],
    skippedHeading: false,
    hasMetaQuote: false,
  });

  const flushCurrent = () => {
    if (!current) return;
    // Strip trailing blank lines from contentLines
    while (
      current.contentLines.length > 0 &&
      current.contentLines[current.contentLines.length - 1].trim() === ""
    ) {
      current.contentLines.pop();
    }
    while (
      current.contentLines.length > 0 &&
      current.contentLines[0].trim() === ""
    ) {
      current.contentLines.shift();
    }

    const msg: ThreadMessage = {
      id: current.id,
      role: current.role,
      createdAt: current.createdAt,
      content: current.contentLines.join("\n"),
    };
    if (current.modelId) msg.modelId = current.modelId;
    if (current.starred) msg.starred = true;
    if (current.isMasteryCheck) msg.isMasteryCheck = true;
    if (current.masteryAction) msg.masteryAction = current.masteryAction;
    if (current.suggestedMastery) msg.suggestedMastery = current.suggestedMastery;
    if (current.quote) msg.quote = current.quote;
    if (current.references) msg.references = current.references;
    if (current.toolCalls) msg.toolCalls = current.toolCalls;
    if (current.provenance) msg.provenance = current.provenance;
    if (current.reasoningLines.length > 0) {
      msg.reasoning = current.reasoningLines.join("\n").trim();
    }
    messages.push(msg);
    current = null;
  };

  for (; i < lines.length; i++) {
    const line = lines[i];

    // Recover gracefully if an earlier message had an unclosed code fence
    const authoritativeHeader = tryParseAuthoritativeMsgMarker(i);
    if (authoritativeHeader) {
      flushCurrent();
      fence = null;
      inReasoning = false;
      inDetails = false;
      current = startDraft(authoritativeHeader);
      continue;
    }

    // Track CommonMark fenced code blocks so literal sentinel comments inside code never split messages
    if (current && !inReasoning) {
      const adv = advanceFenceState(line, fence);
      fence = adv.next;
      if (adv.isFenceLine) {
        current.contentLines.push(line);
        continue;
      }
    }

    if (fence === null) {
      const msgMatch = line.match(MSG_MARKER_RE);
      if (msgMatch) {
        flushCurrent();
        fence = null;
        inReasoning = false;
        inDetails = false;
        const parsed = tryParseMsgHeader(msgMatch[1]);
        current = parsed ? startDraft(parsed) : null;
        continue;
      }
    }

    if (!current) continue;

    if (fence === null && !current.skippedHeading && MSG_HEADING_RE.test(line)) {
      current.skippedHeading = true;
      continue;
    }

    if (fence === null) {
      const metaMatch = line.match(META_MARKER_RE);
      if (metaMatch) {
        try {
          const parsedExtra = JSON.parse(metaMatch[1]) as {
            quote?: string;
            references?: ThreadReference[];
            toolCalls?: ToolCallTrace[];
            provenance?: ContextProvenance;
          };
          if (parsedExtra.quote) {
            current.quote = parsedExtra.quote;
            current.hasMetaQuote = true;
          }
          if (parsedExtra.references) current.references = parsedExtra.references;
          if (parsedExtra.toolCalls) current.toolCalls = parsedExtra.toolCalls;
          if (parsedExtra.provenance) current.provenance = parsedExtra.provenance;
        } catch {
          // Ignore malformed optional metadata comment
        }
        continue;
      }

      if (
        current.hasMetaQuote &&
        current.contentLines.length === 0 &&
        line.startsWith("> 划词引用:")
      ) {
        continue;
      }

      if (line.trim() === "<details>" && !inDetails && current.contentLines.length === 0) {
        inDetails = true;
        continue;
      }
      if (inDetails && line.trim() === "<summary>💭 思考过程</summary>") {
        continue;
      }
      if (REASONING_START_RE.test(line)) {
        inReasoning = true;
        continue;
      }
      if (REASONING_END_RE.test(line)) {
        inReasoning = false;
        continue;
      }
      if (inDetails && line.trim() === "</details>") {
        inDetails = false;
        continue;
      }
    }

    if (inReasoning) {
      current.reasoningLines.push(line);
      continue;
    }
    if (inDetails && line.trim() === "") {
      continue;
    }

    current.contentLines.push(line);
  }

  flushCurrent();

  return {
    schema: "blockmind-thread/v1",
    threadId: String(meta.thread_id || ""),
    blockId: String(meta.block_id || ""),
    sourcePath: String(meta.source_path || ""),
    projectId: String(meta.project_id || "vault"),
    headingPath: Array.isArray(meta.heading_path)
      ? meta.heading_path.map(String)
      : [],
    blockType: (meta.block_type as BlockType) || "paragraph",
    blockExcerpt: String(meta.block_excerpt || ""),
    blockHash: String(meta.block_hash || ""),
    blockFingerprint: String(meta.block_fingerprint || ""),
    memoryMode: (meta.memory_mode as MemoryMode) || "auto",
    modelOverride: meta.model_override ? String(meta.model_override) : undefined,
    bridgeEnabled:
      typeof meta.bridge_enabled === "boolean"
        ? meta.bridge_enabled
        : undefined,
    mastery: (meta.mastery as MasteryStatus) || "unassessed",
    starred: Boolean(meta.starred),
    forkSource: meta.fork_source as ForkSource | undefined,
    rollingSummary: meta.rolling_summary as ThreadDocument["rollingSummary"],
    createdAt: String(meta.created_at || new Date().toISOString()),
    updatedAt: String(meta.updated_at || new Date().toISOString()),
    messages,
  };
}

export interface ThreadSearchFilters {
  projectId?: string;
  sourcePath?: string;
  mastery?: MasteryStatus | "all";
  starredOnly?: boolean;
}

/**
 * Manages persisted Markdown sidecar files inside `settings.threadFolder` (`_ai_threads/`).
 */
export class SidecarStore {
  private byThreadId = new Map<string, ThreadDocument>();
  private bySourcePath = new Map<string, Set<string>>();
  private byProjectId = new Map<string, Set<string>>();
  private indexedMetaByThreadId = new Map<
    string,
    { sourcePath: string; projectId: string }
  >();
  private filePathByThreadId = new Map<string, string>();
  private recentlyWrittenPaths = new Map<
    string,
    { ts: number; updatedAt: string }
  >();

  constructor(
    private app: App,
    private getSettings: () => PluginSettings
  ) {}

  getSidecarPath(thread: ThreadDocument): string {
    const existing = this.filePathByThreadId.get(thread.threadId);
    if (existing) return existing;

    const settings = this.getSettings();
    const threadRoot = normalizeVaultPath(settings.threadFolder) || "_ai_threads";
    const projectSlug = sanitizeFileSegment(thread.projectId || "vault", 36);
    const noteStem = sanitizeFileSegment(stemPosix(thread.sourcePath), 42);
    const filename = `${noteStem}--${thread.threadId}.md`;
    return joinPosix(threadRoot, projectSlug, filename);
  }

  private indexThread(thread: ThreadDocument, filePath: string): void {
    // Remove previous secondary indexes using stored snapshot (immune to in-place object mutation)
    const prevMeta = this.indexedMetaByThreadId.get(thread.threadId);
    if (prevMeta) {
      this.bySourcePath.get(prevMeta.sourcePath)?.delete(thread.threadId);
      this.byProjectId.get(prevMeta.projectId)?.delete(thread.threadId);
    }

    this.byThreadId.set(thread.threadId, thread);
    this.indexedMetaByThreadId.set(thread.threadId, {
      sourcePath: thread.sourcePath,
      projectId: thread.projectId,
    });
    this.filePathByThreadId.set(thread.threadId, filePath);

    let sourceSet = this.bySourcePath.get(thread.sourcePath);
    if (!sourceSet) {
      sourceSet = new Set();
      this.bySourcePath.set(thread.sourcePath, sourceSet);
    }
    sourceSet.add(thread.threadId);

    let projectSet = this.byProjectId.get(thread.projectId);
    if (!projectSet) {
      projectSet = new Set();
      this.byProjectId.set(thread.projectId, projectSet);
    }
    projectSet.add(thread.threadId);
  }

  private removeFromIndex(threadId: string): void {
    const prevMeta = this.indexedMetaByThreadId.get(threadId);
    if (prevMeta) {
      this.bySourcePath.get(prevMeta.sourcePath)?.delete(threadId);
      this.byProjectId.get(prevMeta.projectId)?.delete(threadId);
    }
    this.indexedMetaByThreadId.delete(threadId);
    this.byThreadId.delete(threadId);
    this.filePathByThreadId.delete(threadId);
  }

  async loadAll(): Promise<void> {
    this.byThreadId.clear();
    this.bySourcePath.clear();
    this.byProjectId.clear();
    this.indexedMetaByThreadId.clear();
    this.filePathByThreadId.clear();

    const settings = this.getSettings();
    const threadRoot = normalizeVaultPath(settings.threadFolder) || "_ai_threads";
    const knowledgePrefix = `${threadRoot}/${KNOWLEDGE_SUBFOLDER}/`;
    const files = this.app.vault.getMarkdownFiles();

    for (const file of files) {
      if (file.path.startsWith(knowledgePrefix)) {
        continue;
      }
      if (
        file.path === threadRoot ||
        file.path.startsWith(`${threadRoot}/`)
      ) {
        try {
          const raw = await this.app.vault.cachedRead(file);
          const parsed = parseThreadFromMarkdown(raw);
          if (parsed && parsed.threadId) {
            this.indexThread(parsed, file.path);
          }
        } catch (err) {
          console.error("[BlockMind] Failed to parse sidecar thread:", file.path, err);
        }
      }
    }
  }

  async ensureFolderExists(folderPath: string): Promise<void> {
    const norm = normalizeVaultPath(folderPath);
    if (!norm) return;
    const parts = norm.split("/");
    let current = "";
    for (const part of parts) {
      current = current ? `${current}/${part}` : part;
      const existing = this.app.vault.getAbstractFileByPath(current);
      if (!existing) {
        try {
          await this.app.vault.createFolder(current);
        } catch {
          // Ignore race conditions if created concurrently
        }
      } else if (!(existing instanceof TFolder)) {
        throw new Error(`Path exists and is not a folder: ${current}`);
      }
    }
  }

  async saveThread(thread: ThreadDocument): Promise<void> {
    thread.updatedAt = new Date().toISOString();
    const targetPath = this.getSidecarPath(thread);
    await this.ensureFolderExists(dirnamePosix(targetPath));

    this.recentlyWrittenPaths.set(targetPath, {
      ts: Date.now(),
      updatedAt: thread.updatedAt,
    });

    const content = serializeThreadToMarkdown(thread);
    const existing = this.app.vault.getAbstractFileByPath(targetPath);
    if (existing instanceof TFile) {
      await this.app.vault.modify(existing, content);
    } else {
      await this.app.vault.create(targetPath, content);
    }

    this.indexThread(thread, targetPath);
  }

  async deleteThread(threadId: string): Promise<void> {
    const path = this.filePathByThreadId.get(threadId);
    this.removeFromIndex(threadId);
    if (!path) return;
    this.recentlyWrittenPaths.set(path, {
      ts: Date.now(),
      updatedAt: "__deleted__",
    });
    const file = this.app.vault.getAbstractFileByPath(path);
    if (file instanceof TFile) {
      await this.app.vault.delete(file);
    }
  }

  getThread(threadId: string): ThreadDocument | undefined {
    return this.byThreadId.get(threadId);
  }

  getAllThreads(): ThreadDocument[] {
    return Array.from(this.byThreadId.values()).sort((a, b) =>
      b.updatedAt.localeCompare(a.updatedAt)
    );
  }

  getThreadsForSource(sourcePath: string): ThreadDocument[] {
    const ids = this.bySourcePath.get(normalizeVaultPath(sourcePath));
    if (!ids) return [];
    const out: ThreadDocument[] = [];
    for (const id of ids) {
      const t = this.byThreadId.get(id);
      if (t) out.push(t);
    }
    return out.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  getThreadsForBlock(sourcePath: string, blockId: string): ThreadDocument[] {
    return this.getThreadsForSource(sourcePath).filter(
      (t) => t.blockId === blockId
    );
  }

  getThreadsInStage(projectId: string, stageKey: string): ThreadDocument[] {
    const ids = this.byProjectId.get(projectId);
    if (!ids) return [];
    const out: ThreadDocument[] = [];
    for (const id of ids) {
      const t = this.byThreadId.get(id);
      if (t && t.forkSource?.stageKey === stageKey) {
        out.push(t);
      }
    }
    return out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  searchThreads(
    query: string,
    filters: ThreadSearchFilters = {}
  ): ThreadDocument[] {
    const needle = query.trim().toLowerCase();
    const results: ThreadDocument[] = [];

    for (const thread of this.byThreadId.values()) {
      if (filters.projectId && thread.projectId !== filters.projectId) continue;
      if (filters.sourcePath && thread.sourcePath !== filters.sourcePath) continue;
      if (
        filters.mastery &&
        filters.mastery !== "all" &&
        thread.mastery !== filters.mastery
      ) {
        continue;
      }
      if (filters.starredOnly) {
        const hasStarredMsg = thread.messages.some((m) => m.starred);
        if (!thread.starred && !hasStarredMsg) continue;
      }

      if (!needle) {
        results.push(thread);
        continue;
      }

      const haystack = [
        thread.sourcePath,
        thread.headingPath.join(" "),
        thread.blockExcerpt,
        ...thread.messages.map((m) => m.content),
      ]
        .join("\n")
        .toLowerCase();

      if (haystack.includes(needle)) {
        results.push(thread);
      }
    }

    return results.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  async handleSourceRename(
    oldPath: string,
    newPath: string,
    nextProjectId?: string
  ): Promise<void> {
    const normOld = normalizeVaultPath(oldPath);
    const normNew = normalizeVaultPath(newPath);
    const threads = this.getThreadsForSource(normOld);
    for (const thread of threads) {
      thread.sourcePath = normNew;
      if (nextProjectId) {
        thread.projectId = nextProjectId;
      }
      await this.saveThread(thread);
    }
  }

  async reloadSidecarFile(file: TFile): Promise<boolean> {
    const settings = this.getSettings();
    const threadRoot = normalizeVaultPath(settings.threadFolder) || "_ai_threads";
    const knowledgePrefix = `${threadRoot}/${KNOWLEDGE_SUBFOLDER}/`;
    if (file.path.startsWith(knowledgePrefix)) {
      return false;
    }
    if (
      file.path !== threadRoot &&
      !file.path.startsWith(`${threadRoot}/`)
    ) {
      return false;
    }
    try {
      const raw = await this.app.vault.cachedRead(file);
      const parsed = parseThreadFromMarkdown(raw);
      if (parsed && parsed.threadId) {
        const recent = this.recentlyWrittenPaths.get(file.path);
        if (
          recent &&
          Date.now() - recent.ts < 1500 &&
          recent.updatedAt === parsed.updatedAt
        ) {
          this.recentlyWrittenPaths.delete(file.path);
          return false;
        }
        this.indexThread(parsed, file.path);
        return true;
      }
    } catch {
      // Ignore transient write states
    }
    return false;
  }

  handleSidecarDelete(path: string): boolean {
    const recent = this.recentlyWrittenPaths.get(path);
    if (
      recent &&
      Date.now() - recent.ts < 1500 &&
      recent.updatedAt === "__deleted__"
    ) {
      this.recentlyWrittenPaths.delete(path);
      return false;
    }
    for (const [threadId, filePath] of this.filePathByThreadId.entries()) {
      if (filePath === path) {
        this.removeFromIndex(threadId);
        return true;
      }
    }
    return false;
  }
}

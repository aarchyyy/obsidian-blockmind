import { App, TFile } from "obsidian";
import { toReadableStudyContent } from "../notebook/notebookParser";
import type { PluginSettings, ProjectScope } from "../types/models";
import { sha256HexSync } from "../utils/hash";
import { advanceFenceState, FenceState } from "../utils/markdownFence";
import { dirnamePosix } from "../utils/paths";
import { getProjectMarkdownFiles } from "./projectResolver";
import {
  CachedSectionSummary,
  SummaryCacheStore,
  extractFallbackPreview,
} from "./summaryCache";

export type SummaryLlmRunner = (
  systemPrompt: string,
  userPrompt: string,
  signal?: AbortSignal
) => Promise<string>;

export type SummaryLlmMode = "auto" | "force" | "never";

const ANCHOR_ID_SUFFIX_RE = /\s*\^ai-[a-z0-9]{6,12}(?=\s*$)/gm;

function stripAnchorsForHash(text: string): string {
  return text.replace(ANCHOR_ID_SUFFIX_RE, "");
}

function isAbortError(err: unknown): boolean {
  return Boolean(
    err &&
      typeof err === "object" &&
      (err as { name?: string }).name === "AbortError"
  );
}

export interface TopSectionSlice {
  heading: string;
  startLine: number;
  endLine: number;
  text: string;
  hash: string;
}

/**
 * Splits Markdown content into top-level (H1/H2) sections for stage-level summarization.
 */
export function splitTopSections(content: string): TopSectionSlice[] {
  const lines = content.split(/\r?\n/);
  let start = 0;
  if (lines[0]?.trim() === "---") {
    for (let j = 1; j < lines.length; j++) {
      if (lines[j].trim() === "---" || lines[j].trim() === "...") {
        start = j + 1;
        break;
      }
    }
  }

  const slices: TopSectionSlice[] = [];
  let currentHeading = "导言";
  let currentStart = start;
  let buf: string[] = [];
  let fence: FenceState | null = null;

  const flush = (endLine: number) => {
    const text = buf.join("\n").trim();
    if (!text) return;
    slices.push({
      heading: currentHeading,
      startLine: currentStart,
      endLine,
      text,
      hash: sha256HexSync(stripAnchorsForHash(text)),
    });
  };

  for (let i = start; i < lines.length; i++) {
    const line = lines[i];
    const adv = advanceFenceState(line, fence);
    fence = adv.next;
    const hm =
      !adv.isFenceLine && fence === null
        ? line.match(/^(#{1,2})\s+(.+?)\s*$/)
        : null;
    if (hm) {
      if (buf.some((l) => l.trim().length > 0)) {
        flush(i - 1);
      }
      currentHeading = hm[2]
        .replace(/\s+\^ai-[a-z0-9]{6,12}\s*$/, "")
        .trim();
      currentStart = i;
      buf = [line];
    } else {
      buf.push(line);
    }
  }
  flush(lines.length - 1);

  return slices;
}

/**
 * Generates and caches hierarchical summaries (Section -> Note -> Folder Stage -> Project)
 * keyed by SHA-256 content hashes with bounded concurrency and deterministic fallbacks.
 */
export class SummaryService {
  private inFlight = new Map<
    string,
    Promise<{ summary: string; sections: CachedSectionSummary[] }>
  >();
  private skeletonPreviewCache = new Map<
    string,
    { mtime: number; size: number; preview: string }
  >();

  constructor(
    private app: App,
    private cache: SummaryCacheStore,
    private getSettings: () => PluginSettings,
    private runSummaryLlm: SummaryLlmRunner,
    private canCallSummaryLlm?: () => boolean
  ) {}

  private resolveLlmMode(opts: {
    llmMode?: SummaryLlmMode;
    allowLlm?: boolean;
  }): SummaryLlmMode {
    if (opts.llmMode) return opts.llmMode;
    if (opts.allowLlm === true) return "force";
    if (opts.allowLlm === false) return "never";
    return "auto";
  }

  private isLlmAllowed(mode: SummaryLlmMode): boolean {
    if (mode === "never") return false;
    if (this.canCallSummaryLlm && !this.canCallSummaryLlm()) {
      return false;
    }
    if (mode === "force") return true;
    return this.getSettings().summaryPolicy === "lazy";
  }

  async getNoteSummary(
    file: TFile,
    opts: {
      llmMode?: SummaryLlmMode;
      allowLlm?: boolean;
      skipSectionSummaries?: boolean;
      maxSectionEndLine?: number;
      signal?: AbortSignal;
    } = {}
  ): Promise<{ summary: string; sections: CachedSectionSummary[] }> {
    const rawContent = await this.app.vault.cachedRead(file);
    const content = toReadableStudyContent(file.path, rawContent);
    const hash = sha256HexSync(stripAnchorsForHash(content));
    const cached = this.cache.getNote(file.path);

    if (cached && cached.hash === hash) {
      return { summary: cached.summary, sections: cached.sections };
    }

    const slices = splitTopSections(content);
    const mode = this.resolveLlmMode(opts);
    const shouldCallLlm = this.isLlmAllowed(mode);

    if (!shouldCallLlm) {
      return {
        summary: extractFallbackPreview(content, 280),
        sections: slices.map((s) => ({
          heading: s.heading,
          startLine: s.startLine,
          endLine: s.endLine,
          hash: s.hash,
          summary: extractFallbackPreview(s.text, 220),
        })),
      };
    }

    const flightKey = `note:${file.path}:${hash}:${opts.skipSectionSummaries ? "nos" : "sec"}`;
    const existingFlight = this.inFlight.get(flightKey);
    if (existingFlight) {
      return existingFlight;
    }

    const work = (async (): Promise<{
      summary: string;
      sections: CachedSectionSummary[];
    }> => {
      try {
        const cachedSectionsByHash = new Map<string, CachedSectionSummary>();
        if (cached) {
          for (const sec of cached.sections) {
            cachedSectionsByHash.set(sec.hash, sec);
          }
        }

        const sectionSummaries: CachedSectionSummary[] = [];
        let allSectionLlmOk = true;
        // Generate section summaries only for substantial documents (> 3500 chars) unless skipped
        if (
          !opts.skipSectionSummaries &&
          content.length > 3500 &&
          slices.length > 1
        ) {
          for (const slice of slices) {
            if (opts.signal?.aborted) {
              throw new DOMException("Aborted", "AbortError");
            }
            const reuse = cachedSectionsByHash.get(slice.hash);
            if (reuse) {
              sectionSummaries.push({
                ...reuse,
                startLine: slice.startLine,
                endLine: slice.endLine,
              });
              continue;
            }
            const beyondMaxLine =
              typeof opts.maxSectionEndLine === "number" &&
              slice.endLine >= opts.maxSectionEndLine;
            if (slice.text.length < 350 || beyondMaxLine) {
              sectionSummaries.push({
                heading: slice.heading,
                startLine: slice.startLine,
                endLine: slice.endLine,
                hash: slice.hash,
                summary: extractFallbackPreview(slice.text, 200),
              });
              continue;
            }
            try {
              const secSum = await this.runSummaryLlm(
                "你是技术笔记压缩助手。请用 100-180 字精准提炼本章节核心结论、关键术语/符号、关键数值指标，保留精确标识符，不要废话。",
                `笔记: ${file.path}\n章节: ${slice.heading}\n\n${slice.text.slice(0, 6000)}`,
                opts.signal
              );
              const trimmed = secSum.trim();
              if (!trimmed) allSectionLlmOk = false;
              sectionSummaries.push({
                heading: slice.heading,
                startLine: slice.startLine,
                endLine: slice.endLine,
                hash: slice.hash,
                summary: trimmed || extractFallbackPreview(slice.text, 200),
              });
            } catch (err) {
              if (isAbortError(err) || opts.signal?.aborted) throw err;
              allSectionLlmOk = false;
              sectionSummaries.push({
                heading: slice.heading,
                startLine: slice.startLine,
                endLine: slice.endLine,
                hash: slice.hash,
                summary: extractFallbackPreview(slice.text, 200),
              });
            }
          }
        } else {
          for (const slice of slices) {
            sectionSummaries.push({
              heading: slice.heading,
              startLine: slice.startLine,
              endLine: slice.endLine,
              hash: slice.hash,
              summary: extractFallbackPreview(slice.text, 220),
            });
          }
        }

        const sourceForNoteSummary =
          sectionSummaries.length > 1 && content.length > 5000
            ? sectionSummaries
                .map((s) => `## ${s.heading}\n${s.summary}`)
                .join("\n\n")
            : content.slice(0, 6500);

        let noteSummary = "";
        let noteLlmOk = false;
        try {
          noteSummary = (
            await this.runSummaryLlm(
              "你是技术知识库索引助手。请用 120-220 字概括该笔记的核心主题、核心方法/结论以及关键专有名词或代码符号，便于跨文档检索和全局记忆骨架使用。",
              `笔记路径: ${file.path}\n\n${sourceForNoteSummary}`,
              opts.signal
            )
          ).trim();
          noteLlmOk = noteSummary.length > 0;
        } catch (err) {
          if (isAbortError(err) || opts.signal?.aborted) throw err;
          noteSummary = "";
          noteLlmOk = false;
        }

        const finalSummary = noteSummary || extractFallbackPreview(content, 280);

        // Only cache when full note summary succeeded without error/partial abort
        if (
          noteLlmOk &&
          allSectionLlmOk &&
          !opts.skipSectionSummaries &&
          typeof opts.maxSectionEndLine !== "number"
        ) {
          this.cache.setNote(file.path, {
            hash,
            summary: finalSummary,
            keyTerms: [],
            sections: sectionSummaries,
            updatedAt: new Date().toISOString(),
          });
        }
        return {
          summary: finalSummary,
          sections: sectionSummaries,
        };
      } finally {
        this.inFlight.delete(flightKey);
      }
    })();

    this.inFlight.set(flightKey, work);
    return work;
  }

  /**
   * Returns deterministic sorted stage summaries for notes inside `folderPath` (excluding `excludePath`).
   */
  async getFolderStageSummary(
    folderPath: string,
    projectFiles: TFile[],
    excludePath: string,
    opts: { llmMode?: SummaryLlmMode; allowLlm?: boolean; signal?: AbortSignal } = {}
  ): Promise<string> {
    const peers = projectFiles
      .filter(
        (f) => dirnamePosix(f.path) === folderPath && f.path !== excludePath
      )
      .sort((a, b) => a.path.localeCompare(b.path));

    if (peers.length === 0) return "";

    const mode = this.resolveLlmMode(opts);
    const llmAllowed = this.isLlmAllowed(mode);
    const lines: string[] = [];
    // Limit synchronous lazy LLM calls per stage prompt to 4 peers to protect latency/cost
    const maxLlmPeers = 4;
    let llmCallsUsed = 0;

    for (const peer of peers.slice(0, 18)) {
      const cached = this.cache.getNote(peer.path);
      if (cached) {
        lines.push(`- ${peer.path}: ${cached.summary}`);
        continue;
      }
      const canCallForPeer = llmAllowed && llmCallsUsed < maxLlmPeers;
      if (canCallForPeer) llmCallsUsed++;

      const res = await this.getNoteSummary(peer, {
        llmMode: canCallForPeer ? mode : "never",
        skipSectionSummaries: true,
        signal: opts.signal,
      });
      lines.push(`- ${peer.path}: ${res.summary}`);
    }

    return lines.join("\n");
  }

  /**
   * Builds a deterministic sorted project skeleton from cached summaries (and extracts
   * lightweight previews for uncached notes without spamming API calls).
   */
  async getProjectSkeleton(
    project: ProjectScope,
    projectFiles: TFile[],
    maxNotes = 40
  ): Promise<string> {
    const sorted = projectFiles
      .slice()
      .sort((a, b) => a.path.localeCompare(b.path))
      .slice(0, maxNotes);

    const lines: string[] = [];
    const projCache = this.cache.getProject(project.id);
    if (projCache?.overview) {
      lines.push(`项目总览: ${projCache.overview}`, "");
    }

    for (const file of sorted) {
      const cached = this.cache.getNote(file.path);
      if (cached) {
        lines.push(`- ${file.path}: ${cached.summary}`);
      } else {
        const mtime = file.stat?.mtime ?? 0;
        const size = file.stat?.size ?? 0;
        const memCached = this.skeletonPreviewCache.get(file.path);
        if (memCached && memCached.mtime === mtime && memCached.size === size) {
          lines.push(`- ${file.path}: ${memCached.preview}`);
          continue;
        }
        const raw = await this.app.vault.cachedRead(file);
        const content = toReadableStudyContent(file.path, raw);
        const preview = extractFallbackPreview(content, 160);
        this.skeletonPreviewCache.set(file.path, { mtime, size, preview });
        lines.push(`- ${file.path}: ${preview}`);
      }
    }

    if (projectFiles.length > maxNotes) {
      lines.push(`... (其余 ${projectFiles.length - maxNotes} 篇笔记可通过工具检索)`);
    }

    return lines.join("\n");
  }

  /**
   * Counts how many notes in `project` currently lack a fresh cached summary.
   */
  async countPendingNotes(project: ProjectScope): Promise<{
    total: number;
    pending: number;
  }> {
    const settings = this.getSettings();
    const files = getProjectMarkdownFiles(this.app, project, settings);
    let pending = 0;
    for (const file of files) {
      const raw = await this.app.vault.cachedRead(file);
      const content = toReadableStudyContent(file.path, raw);
      const hash = sha256HexSync(stripAnchorsForHash(content));
      const cached = this.cache.getNote(file.path);
      if (!cached || cached.hash !== hash) {
        pending++;
      }
    }
    return { total: files.length, pending };
  }

  /**
   * Pre-builds hierarchical summaries across an entire project with bounded concurrency.
   */
  async buildProjectSummaries(
    project: ProjectScope,
    onProgress?: (done: number, total: number, currentPath: string) => void,
    signal?: AbortSignal
  ): Promise<void> {
    const settings = this.getSettings();
    const files = getProjectMarkdownFiles(this.app, project, settings);
    const total = files.length;
    let done = 0;

    // Process with concurrency = 2
    const queue = files.slice();
    const worker = async () => {
      while (queue.length > 0) {
        if (signal?.aborted) return;
        const next = queue.shift();
        if (!next) return;
        await this.getNoteSummary(next, { llmMode: "force", signal });
        done++;
        onProgress?.(done, total, next.path);
      }
    };

    await Promise.all([worker(), worker()]);

    if (signal?.aborted || files.length === 0) return;

    // Synthesize project-level overview from note summaries
    const noteDigest = files
      .slice(0, 40)
      .map((f) => {
        const c = this.cache.getNote(f.path);
        return `- ${f.path}: ${c?.summary ?? ""}`;
      })
      .join("\n");
    const projHash = sha256HexSync(noteDigest);
    const existingProj = this.cache.getProject(project.id);
    if (!existingProj || existingProj.hash !== projHash) {
      try {
        const overview = (
          await this.runSummaryLlm(
            "你是项目知识架构师。请根据以下各笔记摘要，用 200-350 字梳理出整个项目的阶段脉络、核心目标、关键模块及文档组织方式。",
            `项目: ${project.name}\n\n${noteDigest}`,
            signal
          )
        ).trim();
        if (overview) {
          this.cache.setProject(project.id, {
            hash: projHash,
            overview,
            updatedAt: new Date().toISOString(),
          });
        }
      } catch {
        // Keep note summaries even if overview call fails
      }
    }

    await this.cache.flush();
  }
}

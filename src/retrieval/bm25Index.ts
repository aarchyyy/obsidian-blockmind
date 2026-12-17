import { advanceFenceState, FenceState } from "../utils/markdownFence";
import { extractExactIdentifiers, tokenize } from "./tokenizer";

export interface IndexedChunk {
  id: number;
  path: string;
  projectId: string;
  heading: string;
  text: string;
  length: number;
  titleTokens: Set<string>;
  exactIds: Set<string>;
}

export interface SearchHit {
  path: string;
  projectId: string;
  heading: string;
  text: string;
  score: number;
}

export interface SearchOptions {
  projectId?: string;
  folder?: string;
  excludePaths?: string[];
  linkedBoostPaths?: Set<string>;
  topK?: number;
}

/**
 * Extension hook reserved for v2 optional local/API embedding retrieval.
 */
export interface VectorRetriever {
  search(
    query: string,
    opts: SearchOptions
  ): Promise<Array<{ path: string; heading: string; text: string; score: number }>>;
}

interface RawSection {
  heading: string;
  text: string;
}

function stripFrontmatter(content: string): string {
  const lines = content.split(/\r?\n/);
  if (lines.length === 0 || lines[0].trim() !== "---") return content;
  for (let i = 1; i < lines.length; i++) {
    const t = lines[i].trim();
    if (t === "---" || t === "...") {
      return lines.slice(i + 1).join("\n");
    }
  }
  return content;
}

/**
 * Splits a Markdown document into heading-delimited sections (H1/H2/H3),
 * further windowing oversized sections for crisp BM25 retrieval.
 */
export function splitMarkdownIntoSections(
  content: string,
  maxChunkChars = 1400,
  overlapChars = 150
): RawSection[] {
  const body = stripFrontmatter(content);
  const lines = body.split(/\r?\n/);
  const rawSections: RawSection[] = [];

  let currentHeading = "正文";
  let buf: string[] = [];
  let fence: FenceState | null = null;

  const flush = () => {
    const joined = buf.join("\n").trim();
    if (joined) {
      rawSections.push({ heading: currentHeading, text: joined });
    }
    buf = [];
  };

  for (const line of lines) {
    const adv = advanceFenceState(line, fence);
    fence = adv.next;
    const hm =
      !adv.isFenceLine && fence === null
        ? line.match(/^(#{1,3})\s+(.+?)\s*$/)
        : null;
    if (hm) {
      flush();
      currentHeading = hm[2].replace(/\s+\^ai-[a-z0-9]{6,12}\s*$/, "").trim();
      buf.push(line);
    } else {
      buf.push(line);
    }
  }
  flush();

  const out: RawSection[] = [];
  for (const sec of rawSections) {
    if (sec.text.length <= maxChunkChars) {
      out.push(sec);
      continue;
    }
    let start = 0;
    let part = 1;
    while (start < sec.text.length) {
      let end = Math.min(sec.text.length, start + maxChunkChars);
      if (end < sec.text.length && end > start) {
        const prevCode = sec.text.charCodeAt(end - 1);
        if (prevCode >= 0xd800 && prevCode <= 0xdbff) {
          end--;
        }
      }
      out.push({
        heading: part === 1 ? sec.heading : `${sec.heading} (片段 ${part})`,
        text: sec.text.slice(start, end),
      });
      if (end >= sec.text.length) break;
      start = Math.max(start + 1, end - overlapChars);
      const startCode = sec.text.charCodeAt(start);
      if (startCode >= 0xdc00 && startCode <= 0xdfff && start + 1 < end) {
        start++;
      }
      part++;
    }
  }

  return out;
}

/**
 * Extracts a targeted section (or document opening) for tool `read_note_section`.
 */
export function readNoteSectionFromContent(
  content: string,
  heading?: string,
  maxChars = 4000
): { heading: string; text: string; truncated: boolean } {
  const body = stripFrontmatter(content);
  if (!heading || !heading.trim()) {
    const truncated = body.length > maxChars;
    return {
      heading: "文档全文/开头",
      text: truncated ? body.slice(0, maxChars) + "\n...(已截断)" : body,
      truncated,
    };
  }

  const lines = body.split(/\r?\n/);
  const normalizedHeading = heading
    .trim()
    .replace(/^#{1,6}\s+/, "")
    .replace(/\s*\(片段\s*\d+\)\s*$/, "")
    .trim();
  const needle = normalizedHeading.toLowerCase();

  let startIdx = -1;
  let targetLevel = 6;
  let matchedHeading = heading;

  // Prefer exact heading match first, then substring match (ignoring fenced code blocks)
  for (let pass = 0; pass < 2 && startIdx < 0; pass++) {
    let fence: FenceState | null = null;
    for (let i = 0; i < lines.length; i++) {
      const adv = advanceFenceState(lines[i], fence);
      fence = adv.next;
      if (adv.isFenceLine || fence !== null) continue;

      const hm = lines[i].match(/^(#{1,6})\s+(.+?)\s*$/);
      if (!hm) continue;
      const cleanTitle = hm[2]
        .replace(/\s+\^ai-[a-z0-9]{6,12}\s*$/, "")
        .trim();
      const lower = cleanTitle.toLowerCase();
      if (
        (pass === 0 && lower === needle) ||
        (pass === 1 && lower.includes(needle))
      ) {
        startIdx = i;
        targetLevel = hm[1].length;
        matchedHeading = cleanTitle;
        break;
      }
    }
  }

  if (startIdx < 0) {
    const truncated = body.length > maxChars;
    return {
      heading: "未匹配到指定标题，返回文档开头",
      text: truncated ? body.slice(0, maxChars) + "\n...(已截断)" : body,
      truncated,
    };
  }

  let endIdx = lines.length;
  let fenceAfter: FenceState | null = null;
  for (let i = startIdx + 1; i < lines.length; i++) {
    const adv = advanceFenceState(lines[i], fenceAfter);
    fenceAfter = adv.next;
    if (adv.isFenceLine || fenceAfter !== null) continue;

    const hm = lines[i].match(/^(#{1,6})\s+/);
    if (hm && hm[1].length <= targetLevel) {
      endIdx = i;
      break;
    }
  }

  const sectionText = lines.slice(startIdx, endIdx).join("\n").trim();
  const truncated = sectionText.length > maxChars;
  return {
    heading: matchedHeading,
    text: truncated
      ? sectionText.slice(0, maxChars) + "\n...(章节已截断)"
      : sectionText,
    truncated,
  };
}

/**
 * Incremental Okapi BM25 index over project Markdown sections with exact symbol
 * boosting and 1-hop Obsidian wikilink affinity.
 */
export class BM25Index {
  private nextChunkId = 1;
  private chunks = new Map<number, IndexedChunk>();
  private chunkIdsByPath = new Map<string, number[]>();
  private termsByChunkId = new Map<number, string[]>();
  private postings = new Map<string, Map<number, number>>();
  private totalLength = 0;

  private readonly k1 = 1.5;
  private readonly b = 0.75;

  get chunkCount(): number {
    return this.chunks.size;
  }

  clear(): void {
    this.nextChunkId = 1;
    this.chunks.clear();
    this.chunkIdsByPath.clear();
    this.termsByChunkId.clear();
    this.postings.clear();
    this.totalLength = 0;
  }

  removeDocument(path: string): void {
    const ids = this.chunkIdsByPath.get(path);
    if (!ids) return;

    for (const id of ids) {
      const chunk = this.chunks.get(id);
      if (chunk) {
        this.totalLength = Math.max(0, this.totalLength - chunk.length);
        this.chunks.delete(id);
      }
      const terms = this.termsByChunkId.get(id) ?? [];
      for (const term of terms) {
        const docMap = this.postings.get(term);
        if (docMap && docMap.delete(id) && docMap.size === 0) {
          this.postings.delete(term);
        }
      }
      this.termsByChunkId.delete(id);
    }
    this.chunkIdsByPath.delete(path);
  }

  indexDocument(path: string, projectId: string, content: string): void {
    this.removeDocument(path);
    const sections = splitMarkdownIntoSections(content);
    if (sections.length === 0) return;

    const newIds: number[] = [];
    for (const sec of sections) {
      const id = this.nextChunkId++;
      const combinedForTokens = `${path} ${sec.heading}\n${sec.text}`;
      const tokens = tokenize(combinedForTokens);
      if (tokens.length === 0) continue;

      const titleTokens = new Set(tokenize(`${path} ${sec.heading}`));
      const exactIds = new Set(extractExactIdentifiers(sec.text));

      const tfMap = new Map<string, number>();
      for (const t of tokens) {
        tfMap.set(t, (tfMap.get(t) ?? 0) + 1);
      }

      for (const [term, tf] of tfMap.entries()) {
        let posting = this.postings.get(term);
        if (!posting) {
          posting = new Map();
          this.postings.set(term, posting);
        }
        posting.set(id, tf);
      }
      this.termsByChunkId.set(id, Array.from(tfMap.keys()));

      this.chunks.set(id, {
        id,
        path,
        projectId,
        heading: sec.heading,
        text: sec.text,
        length: tokens.length,
        titleTokens,
        exactIds,
      });
      this.totalLength += tokens.length;
      newIds.push(id);
    }

    if (newIds.length > 0) {
      this.chunkIdsByPath.set(path, newIds);
    }
  }

  search(query: string, opts: SearchOptions = {}): SearchHit[] {
    const N = this.chunks.size;
    if (N === 0 || !query.trim()) return [];

    const queryTokens = tokenize(query);
    if (queryTokens.length === 0) return [];

    const uniqueQueryTerms = Array.from(new Set(queryTokens));
    const queryExactIds = extractExactIdentifiers(query);
    const avgdl = this.totalLength / N || 1;
    const excludeSet = new Set(opts.excludePaths ?? []);
    const folderPrefix = opts.folder?.replace(/^\/+|\/+$/g, "") || "";
    const topK = opts.topK ?? 6;

    const scores = new Map<number, number>();

    for (const term of uniqueQueryTerms) {
      const posting = this.postings.get(term);
      if (!posting) continue;

      const df = posting.size;
      const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5));

      for (const [chunkId, tf] of posting.entries()) {
        const chunk = this.chunks.get(chunkId);
        if (!chunk) continue;
        if (opts.projectId && chunk.projectId !== opts.projectId) continue;
        if (excludeSet.has(chunk.path)) continue;
        if (
          folderPrefix &&
          chunk.path !== folderPrefix &&
          !chunk.path.startsWith(`${folderPrefix}/`)
        ) {
          continue;
        }

        const normLen = 1 - this.b + this.b * (chunk.length / avgdl);
        let termScore =
          idf * ((tf * (this.k1 + 1)) / (tf + this.k1 * normLen));

        if (chunk.titleTokens.has(term)) {
          termScore *= 1.6;
        }

        scores.set(chunkId, (scores.get(chunkId) ?? 0) + termScore);
      }
    }

    const hits: SearchHit[] = [];
    for (const [chunkId, baseScore] of scores.entries()) {
      const chunk = this.chunks.get(chunkId);
      if (!chunk) continue;

      let finalScore = baseScore;
      // Exact technical symbol boost
      for (const qId of queryExactIds) {
        if (chunk.exactIds.has(qId)) {
          finalScore *= 2.2;
          break;
        }
      }
      // 1-hop Obsidian wikilink neighbor boost
      if (opts.linkedBoostPaths?.has(chunk.path)) {
        finalScore *= 1.35;
      }

      hits.push({
        path: chunk.path,
        projectId: chunk.projectId,
        heading: chunk.heading,
        text: chunk.text,
        score: finalScore,
      });
    }

    hits.sort((a, b) => b.score - a.score);
    return hits.slice(0, topK);
  }
}

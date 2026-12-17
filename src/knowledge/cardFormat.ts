import type {
  CardLinkRelation,
  KnowledgeCard,
  KnowledgeCardLink,
  MasteryStatus,
} from "../types/models";
import { sha256HexSync } from "../utils/hash";
import { advanceFenceState, FenceState } from "../utils/markdownFence";

export const KNOWLEDGE_SUBFOLDER = "_knowledge";

const VALID_RELATIONS = new Set<CardLinkRelation>([
  "prerequisite",
  "extends",
  "contrasts",
  "applies",
]);

const VALID_MASTERY = new Set<MasteryStatus>([
  "unassessed",
  "learning",
  "shaky",
  "mastered",
]);

/**
 * Computes deterministic SHA-256 content digest over distilled semantics for
 * incremental SQLite synchronization and embedding cache invalidation.
 */
export function computeCardContentHash(
  card: Pick<
    KnowledgeCard,
    "coreQuestion" | "conciseAnswer" | "concepts" | "misconceptions"
  >
): string {
  const payload = JSON.stringify({
    q: card.coreQuestion.trim(),
    a: card.conciseAnswer.trim(),
    c: card.concepts.map((s) => s.trim()).filter(Boolean),
    m: card.misconceptions.map((s) => s.trim()).filter(Boolean),
  });
  return sha256HexSync(payload);
}

/**
 * Serializes a KnowledgeCard into a clean, Obsidian-readable Markdown file
 * stored under `_ai_threads/_knowledge/<project>/<cardId>.md`.
 */
export function serializeKnowledgeCardToMarkdown(card: KnowledgeCard): string {
  const contentHash = card.contentHash || computeCardContentHash(card);
  const fm: string[] = [
    "---",
    `schema: ${JSON.stringify("blockmind-card/v1")}`,
    `card_id: ${JSON.stringify(card.cardId)}`,
    `project_id: ${JSON.stringify(card.projectId)}`,
  ];
  if (card.threadId) {
    fm.push(`thread_id: ${JSON.stringify(card.threadId)}`);
  }
  if (card.sourcePath) {
    fm.push(`source_path: ${JSON.stringify(card.sourcePath)}`);
  }
  if (card.blockId) {
    fm.push(`block_id: ${JSON.stringify(card.blockId)}`);
  }
  fm.push(`heading_path: ${JSON.stringify(card.headingPath)}`);
  fm.push(`core_question: ${JSON.stringify(card.coreQuestion)}`);
  fm.push(`concise_answer: ${JSON.stringify(card.conciseAnswer)}`);
  fm.push(`concepts: ${JSON.stringify(card.concepts)}`);
  fm.push(`misconceptions: ${JSON.stringify(card.misconceptions)}`);
  fm.push(`links: ${JSON.stringify(card.links)}`);
  fm.push(`mastery: ${JSON.stringify(card.mastery)}`);
  fm.push(`origin: ${JSON.stringify(card.origin)}`);
  fm.push(`distilled_msg_count: ${Number(card.distilledMsgCount) || 0}`);
  fm.push(`content_hash: ${JSON.stringify(contentHash)}`);
  fm.push(`created_at: ${JSON.stringify(card.createdAt)}`);
  fm.push(`updated_at: ${JSON.stringify(card.updatedAt)}`);
  fm.push("---");

  const lines: string[] = [
    ...fm,
    "",
    `# 核心问题`,
    card.coreQuestion.trim(),
    "",
    `## 精炼结论`,
    card.conciseAnswer.trim(),
  ];

  if (card.concepts.length > 0) {
    lines.push("", "## 关键概念");
    for (const c of card.concepts) {
      lines.push(`- ${c}`);
    }
  }

  if (card.misconceptions.length > 0) {
    lines.push("", "## 易错与盲点");
    for (const m of card.misconceptions) {
      lines.push(`- ${m}`);
    }
  }

  if (card.links.length > 0) {
    lines.push("", "## 关联旧知");
    for (const link of card.links) {
      const suffix = link.reason ? ` — ${link.reason}` : "";
      lines.push(`- [${link.relation}] ${link.targetCardId}${suffix}`);
    }
  }

  if (card.customSections?.trim()) {
    lines.push("", card.customSections.trim());
  }

  if (card.sourcePath) {
    const anchor = card.blockId ? `#^${card.blockId}` : "";
    lines.push("", `来源: ${card.sourcePath}${anchor}`);
  }

  return lines.join("\n").trimEnd() + "\n";
}

function parseScalar(rawVal: string): unknown {
  const trimmed = rawVal.trim();
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) {
    return Number(trimmed);
  }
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

function parseEditedBodySections(bodyLines: string[]): {
  coreQuestion?: string;
  conciseAnswer?: string;
  concepts?: string[];
  hasConceptsSection: boolean;
  misconceptions?: string[];
  hasMisconceptionsSection: boolean;
  customSections?: string;
} {
  // Strip trailing footer `来源: ...` line only at the bottom of the card
  let trimmedEnd = bodyLines.length;
  while (trimmedEnd > 0 && !bodyLines[trimmedEnd - 1].trim()) {
    trimmedEnd--;
  }
  if (
    trimmedEnd > 0 &&
    /^来源:\s*\S+/.test(bodyLines[trimmedEnd - 1].trim())
  ) {
    trimmedEnd--;
  }

  let section:
    | "none"
    | "q"
    | "a"
    | "concepts"
    | "misconceptions"
    | "links"
    | "custom" = "none";
  const qBuf: string[] = [];
  const aBuf: string[] = [];
  const concepts: string[] = [];
  const misconceptions: string[] = [];
  const customBuf: string[] = [];
  let hasConceptsSection = false;
  let hasMisconceptionsSection = false;
  let fence: FenceState | null = null;

  for (let i = 0; i < trimmedEnd; i++) {
    const line = bodyLines[i];
    const adv = advanceFenceState(line, fence);
    fence = adv.next;
    if (fence === null && !adv.isFenceLine) {
      const t = line.trim();
      if (t === "# 核心问题") {
        section = "q";
        continue;
      }
      if (t === "## 精炼结论") {
        section = "a";
        continue;
      }
      if (t === "## 关键概念") {
        section = "concepts";
        hasConceptsSection = true;
        continue;
      }
      if (t === "## 易错与盲点") {
        section = "misconceptions";
        hasMisconceptionsSection = true;
        continue;
      }
      if (t === "## 关联旧知") {
        section = "links";
        continue;
      }
      if (/^##\s+/.test(t)) {
        section = "custom";
        customBuf.push(line);
        continue;
      }
    }

    if (section === "q") {
      qBuf.push(line);
    } else if (section === "a") {
      aBuf.push(line);
    } else if (section === "concepts") {
      const item = line.replace(/^\s*[-*+]\s+/, "").trim();
      if (item) concepts.push(item);
    } else if (section === "misconceptions") {
      const item = line.replace(/^\s*[-*+]\s+/, "").trim();
      if (item) misconceptions.push(item);
    } else if (section === "custom") {
      customBuf.push(line);
    }
  }

  return {
    coreQuestion: qBuf.join("\n").trim() || undefined,
    conciseAnswer: aBuf.join("\n").trim() || undefined,
    concepts: hasConceptsSection ? concepts : concepts.length > 0 ? concepts : undefined,
    hasConceptsSection,
    misconceptions: hasMisconceptionsSection
      ? misconceptions
      : misconceptions.length > 0
        ? misconceptions
        : undefined,
    hasMisconceptionsSection,
    customSections: customBuf.join("\n").trim() || undefined,
  };
}

function sanitizeLinks(raw: unknown, selfCardId?: string): KnowledgeCardLink[] {
  if (!Array.isArray(raw)) return [];
  const out: KnowledgeCardLink[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const obj = item as Partial<KnowledgeCardLink>;
    if (!obj.targetCardId || typeof obj.targetCardId !== "string") continue;
    const tid = obj.targetCardId.trim();
    if (!tid || (selfCardId && tid === selfCardId)) continue;
    const rel =
      obj.relation && VALID_RELATIONS.has(obj.relation)
        ? obj.relation
        : "extends";
    const dedupKey = `${tid}::${rel}`;
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);
    out.push({
      targetCardId: tid,
      relation: rel,
      reason:
        typeof obj.reason === "string" && obj.reason.trim()
          ? obj.reason.trim()
          : undefined,
    });
  }
  return out;
}

/**
 * Parses a Markdown knowledge card file back into a KnowledgeCard, respecting
 * manual edits made directly in the Markdown body or Obsidian Properties frontmatter.
 */
export function parseKnowledgeCardFromMarkdown(raw: string): KnowledgeCard | null {
  const lines = raw.split(/\r?\n/);
  if (lines.length < 3 || lines[0].trim() !== "---") return null;

  let fmEnd = -1;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i].trim() === "---") {
      fmEnd = i;
      break;
    }
  }
  if (fmEnd < 0) return null;

  const meta: Record<string, unknown> = {};
  let activeListKey: string | null = null;
  for (let i = 1; i < fmEnd; i++) {
    const line = lines[i];
    if (activeListKey && /^\s*[-*]\s+/.test(line)) {
      const itemRaw = line.replace(/^\s*[-*]\s+/, "");
      const arr = Array.isArray(meta[activeListKey])
        ? (meta[activeListKey] as unknown[])
        : [];
      arr.push(parseScalar(itemRaw));
      meta[activeListKey] = arr;
      continue;
    }
    const colonIdx = line.indexOf(":");
    if (colonIdx <= 0) {
      if (!line.trim()) activeListKey = null;
      continue;
    }
    const key = line.slice(0, colonIdx).trim();
    const val = line.slice(colonIdx + 1);
    if (!val.trim()) {
      meta[key] = [];
      activeListKey = key;
    } else {
      meta[key] = parseScalar(val);
      activeListKey = null;
    }
  }

  if (meta.schema !== "blockmind-card/v1" || !meta.card_id) {
    return null;
  }

  let coreQuestion = String(meta.core_question || "").trim();
  let conciseAnswer = String(meta.concise_answer || "").trim();
  let concepts = Array.isArray(meta.concepts)
    ? meta.concepts.map((c) => String(c).trim()).filter(Boolean)
    : [];
  let misconceptions = Array.isArray(meta.misconceptions)
    ? meta.misconceptions.map((m) => String(m).trim()).filter(Boolean)
    : [];

  const storedHash =
    typeof meta.content_hash === "string" ? meta.content_hash : "";
  const fmHash = computeCardContentHash({
    coreQuestion,
    conciseAnswer,
    concepts,
    misconceptions,
  });

  const bodyParsed = parseEditedBodySections(lines.slice(fmEnd + 1));
  if (bodyParsed.coreQuestion && bodyParsed.conciseAnswer) {
    const nextConcepts = bodyParsed.hasConceptsSection
      ? bodyParsed.concepts ?? []
      : concepts;
    const nextMisconceptions = bodyParsed.hasMisconceptionsSection
      ? bodyParsed.misconceptions ?? []
      : misconceptions;
    const bodyHash = computeCardContentHash({
      coreQuestion: bodyParsed.coreQuestion,
      conciseAnswer: bodyParsed.conciseAnswer,
      concepts: nextConcepts,
      misconceptions: nextMisconceptions,
    });
    const fmEditedAlone =
      Boolean(storedHash) && fmHash !== storedHash && bodyHash === storedHash;
    if (!fmEditedAlone && bodyHash !== fmHash) {
      coreQuestion = bodyParsed.coreQuestion;
      conciseAnswer = bodyParsed.conciseAnswer;
      concepts = nextConcepts;
      misconceptions = nextMisconceptions;
    }
  }

  if (!coreQuestion && !conciseAnswer) {
    return null;
  }

  const rawMastery = String(meta.mastery || "unassessed") as MasteryStatus;
  const mastery = VALID_MASTERY.has(rawMastery) ? rawMastery : "unassessed";
  const now = new Date().toISOString();
  const cardIdStr = String(meta.card_id);

  return {
    schema: "blockmind-card/v1",
    cardId: cardIdStr,
    projectId: String(meta.project_id || "vault"),
    threadId: meta.thread_id ? String(meta.thread_id) : undefined,
    sourcePath: meta.source_path ? String(meta.source_path) : undefined,
    blockId: meta.block_id ? String(meta.block_id) : undefined,
    headingPath: Array.isArray(meta.heading_path)
      ? meta.heading_path.map(String)
      : [],
    coreQuestion,
    conciseAnswer,
    concepts,
    misconceptions,
    links: sanitizeLinks(meta.links, cardIdStr),
    mastery,
    origin: meta.origin === "mcp" ? "mcp" : "obsidian",
    distilledMsgCount: Number(meta.distilled_msg_count) || 0,
    contentHash: computeCardContentHash({
      coreQuestion,
      conciseAnswer,
      concepts,
      misconceptions,
    }),
    customSections: bodyParsed.customSections,
    createdAt: String(meta.created_at || now),
    updatedAt: String(meta.updated_at || now),
  };
}

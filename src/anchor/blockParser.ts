import type { BlockType, ParsedBlock } from "../types/models";
import { shortHash } from "../utils/hash";

const AI_ID_INLINE_RE = /(?:^|\s)\^(ai-[a-z0-9]{6,12})\s*$/;
const AI_ID_STANDALONE_RE = /^\s*\^(ai-[a-z0-9]{6,12})\s*$/;
const HEADING_RE = /^(#{1,6})\s+(.+?)\s*#*\s*$/;
const LIST_ITEM_RE = /^(\s*)(?:[-*+]|\d+[.)])\s+(.*)$/;
const FENCE_OPEN_RE = /^(\s*)(`{3,}|~{3,})(.*)$/;
const MATH_FENCE_RE = /^\s*\$\$\s*$/;
const SINGLE_LINE_MATH_RE = /^\s*\$\$.+\$\$\s*$/;
const TABLE_SEP_RE =
  /^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?\s*$/;
const BLOCKQUOTE_RE = /^\s*>/;
const CALLOUT_START_RE = /^\s*>\s*\[![^\]]+\]/;
const HR_RE = /^\s*(?:[-*_]\s*){3,}$/;

/**
 * Strips Markdown syntax and whitespace to create a stable text fingerprint
 * resilient to minor formatting edits.
 */
export function normalizeForFingerprint(text: string): string {
  return text
    .replace(AI_ID_INLINE_RE, "")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/\[\[([^|\]]+)\|([^\]]+)\]\]/g, "$2")
    .replace(/\[\[([^\]]+)\]\]/g, "$1")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/^\s*>\s*/gm, "")
    .replace(/^\s*(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?/gm, "")
    .replace(/[`*_~]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

export function stripTrailingBlockId(text: string): {
  clean: string;
  blockId?: string;
} {
  const match = text.match(AI_ID_INLINE_RE);
  if (!match) {
    return { clean: text };
  }
  const idx = text.lastIndexOf(`^${match[1]}`);
  const clean = (idx >= 0 ? text.slice(0, idx) : text).replace(/\s+$/, "");
  return { clean, blockId: match[1] };
}

/**
 * Computes Jaccard similarity over character n-grams (trigrams for >= 3 chars,
 * bigrams/unigrams fallback for very short strings).
 */
export function computeTrigramSimilarity(a: string, b: string): number {
  const na = a.trim();
  const nb = b.trim();
  if (!na || !nb) return 0;
  if (na === nb) return 1;

  const n = Math.min(3, Math.max(1, Math.min(na.length, nb.length)));
  const gramsA = new Set<string>();
  const gramsB = new Set<string>();

  for (let i = 0; i <= na.length - n; i++) {
    gramsA.add(na.slice(i, i + n));
  }
  for (let i = 0; i <= nb.length - n; i++) {
    gramsB.add(nb.slice(i, i + n));
  }

  let intersection = 0;
  for (const g of gramsA) {
    if (gramsB.has(g)) intersection++;
  }
  const union = gramsA.size + gramsB.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

function getFrontmatterEndLine(lines: string[]): number {
  if (lines.length === 0 || lines[0].trim() !== "---") {
    return 0;
  }
  for (let i = 1; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (trimmed === "---" || trimmed === "...") {
      return i + 1;
    }
  }
  return 0;
}

function consumeTrailingStandaloneBlockId(
  lines: string[],
  endLine: number
): { anchorLine: number; blockId?: string } {
  if (endLine + 1 < lines.length) {
    const nextMatch = lines[endLine + 1].match(AI_ID_STANDALONE_RE);
    if (nextMatch) {
      return { anchorLine: endLine + 1, blockId: nextMatch[1] };
    }
    if (
      lines[endLine + 1].trim() === "" &&
      endLine + 2 < lines.length
    ) {
      const afterBlankMatch = lines[endLine + 2].match(AI_ID_STANDALONE_RE);
      if (afterBlankMatch) {
        return { anchorLine: endLine + 2, blockId: afterBlankMatch[1] };
      }
    }
  }
  return { anchorLine: endLine };
}

function isBlockStarter(lines: string[], idx: number): boolean {
  const line = lines[idx];
  if (line.trim() === "") return true;
  if (HEADING_RE.test(line)) return true;
  if (FENCE_OPEN_RE.test(line)) return true;
  if (MATH_FENCE_RE.test(line)) return true;
  if (SINGLE_LINE_MATH_RE.test(line)) return true;
  if (LIST_ITEM_RE.test(line)) return true;
  if (BLOCKQUOTE_RE.test(line)) return true;
  if (HR_RE.test(line)) return true;
  if (
    idx + 1 < lines.length &&
    line.includes("|") &&
    TABLE_SEP_RE.test(lines[idx + 1])
  ) {
    return true;
  }
  return false;
}

/**
 * Parses a Markdown document into independent logical blocks (paragraphs,
 * individual list items including nested items as separate blocks, headings,
 * fenced code blocks, callouts/blockquotes, and tables).
 */
export function parseMarkdownBlocks(content: string): ParsedBlock[] {
  const lines = content.split(/\r?\n/);
  const blocks: ParsedBlock[] = [];
  const headingStack: Array<{ level: number; text: string }> = [];

  let i = getFrontmatterEndLine(lines);

  const pushBlock = (
    type: BlockType,
    startLine: number,
    endLine: number,
    anchorLine: number,
    rawLines: string[],
    explicitBlockId?: string
  ) => {
    const text = rawLines.join("\n");
    const stripped = explicitBlockId
      ? { clean: text, blockId: explicitBlockId }
      : stripTrailingBlockId(text);
    const cleanText = stripped.clean;
    if (!cleanText.trim()) return;

    const fingerprint = normalizeForFingerprint(cleanText);
    const contentHash = shortHash(fingerprint || cleanText.trim(), 16);

    blocks.push({
      blockId: stripped.blockId,
      type,
      startLine,
      endLine,
      anchorLine,
      text,
      cleanText,
      headingPath: headingStack.map((h) => h.text),
      fingerprint,
      contentHash,
    });
  };

  while (i < lines.length) {
    const line = lines[i];

    if (line.trim() === "" || HR_RE.test(line)) {
      i++;
      continue;
    }

    // Standalone ^ai-xxxxxx line left orphaned in document: skip as block
    if (AI_ID_STANDALONE_RE.test(line)) {
      i++;
      continue;
    }

    // 1. Heading
    const headingMatch = line.match(HEADING_RE);
    if (headingMatch) {
      const level = headingMatch[1].length;
      const { clean } = stripTrailingBlockId(headingMatch[2]);
      while (
        headingStack.length > 0 &&
        headingStack[headingStack.length - 1].level >= level
      ) {
        headingStack.pop();
      }
      headingStack.push({ level, text: clean.trim() });
      pushBlock("heading", i, i, i, [line]);
      i++;
      continue;
    }

    // 2. Fenced code block
    const fenceMatch = line.match(FENCE_OPEN_RE);
    if (fenceMatch) {
      const fence = fenceMatch[2];
      const fenceChar = fence[0];
      const fenceLen = fence.length;
      const startLine = i;
      let endLine = lines.length - 1;
      for (let j = i + 1; j < lines.length; j++) {
        const trimmed = lines[j].trim();
        if (
          trimmed.startsWith(fenceChar.repeat(fenceLen)) &&
          new RegExp(`^\\${fenceChar}{${fenceLen},}\\s*$`).test(trimmed)
        ) {
          endLine = j;
          break;
        }
      }
      const trailing = consumeTrailingStandaloneBlockId(lines, endLine);
      pushBlock(
        "code",
        startLine,
        endLine,
        trailing.anchorLine,
        lines.slice(startLine, endLine + 1),
        trailing.blockId
      );
      i = trailing.anchorLine + 1;
      continue;
    }

    // 2.5 Display Math Block ($$ ... $$ single-line or multi-line)
    if (SINGLE_LINE_MATH_RE.test(line)) {
      const trailing = consumeTrailingStandaloneBlockId(lines, i);
      pushBlock(
        "math",
        i,
        i,
        trailing.anchorLine,
        [line],
        trailing.blockId
      );
      i = trailing.anchorLine + 1;
      continue;
    }

    if (MATH_FENCE_RE.test(line)) {
      const startLine = i;
      let endLine = lines.length - 1;
      for (let j = i + 1; j < lines.length; j++) {
        if (MATH_FENCE_RE.test(lines[j])) {
          endLine = j;
          break;
        }
      }
      const trailing = consumeTrailingStandaloneBlockId(lines, endLine);
      pushBlock(
        "math",
        startLine,
        endLine,
        trailing.anchorLine,
        lines.slice(startLine, endLine + 1),
        trailing.blockId
      );
      i = trailing.anchorLine + 1;
      continue;
    }

    // 3. Markdown Table
    if (
      i + 1 < lines.length &&
      line.includes("|") &&
      TABLE_SEP_RE.test(lines[i + 1])
    ) {
      const startLine = i;
      let endLine = i + 1;
      while (
        endLine + 1 < lines.length &&
        lines[endLine + 1].trim() !== "" &&
        lines[endLine + 1].includes("|") &&
        !AI_ID_STANDALONE_RE.test(lines[endLine + 1])
      ) {
        endLine++;
      }
      const trailing = consumeTrailingStandaloneBlockId(lines, endLine);
      pushBlock(
        "table",
        startLine,
        endLine,
        trailing.anchorLine,
        lines.slice(startLine, endLine + 1),
        trailing.blockId
      );
      i = trailing.anchorLine + 1;
      continue;
    }

    // 4. Callout or Blockquote
    if (BLOCKQUOTE_RE.test(line)) {
      const startLine = i;
      const isCallout = CALLOUT_START_RE.test(line);
      let endLine = i;
      while (
        endLine + 1 < lines.length &&
        BLOCKQUOTE_RE.test(lines[endLine + 1])
      ) {
        endLine++;
      }
      const rawSlice = lines.slice(startLine, endLine + 1);
      const hasInlineId = Boolean(
        stripTrailingBlockId(rawSlice.join("\n")).blockId
      );
      const trailing = hasInlineId
        ? { anchorLine: endLine, blockId: undefined }
        : consumeTrailingStandaloneBlockId(lines, endLine);
      pushBlock(
        isCallout ? "callout" : "blockquote",
        startLine,
        endLine,
        trailing.anchorLine,
        rawSlice,
        trailing.blockId
      );
      i = trailing.anchorLine + 1;
      continue;
    }

    // 5. Individual List Item (critical for dense bulleted technical notes)
    const listMatch = line.match(LIST_ITEM_RE);
    if (listMatch) {
      const startLine = i;
      let endLine = i;
      while (endLine + 1 < lines.length) {
        const next = lines[endLine + 1];
        if (next.trim() === "") break;
        if (LIST_ITEM_RE.test(next)) break;
        if (AI_ID_STANDALONE_RE.test(next)) break;
        if (
          HEADING_RE.test(next) ||
          FENCE_OPEN_RE.test(next) ||
          MATH_FENCE_RE.test(next) ||
          BLOCKQUOTE_RE.test(next) ||
          HR_RE.test(next)
        ) {
          break;
        }
        endLine++;
      }
      const rawSlice = lines.slice(startLine, endLine + 1);
      const hasInlineId = Boolean(
        stripTrailingBlockId(rawSlice.join("\n")).blockId
      );
      const trailing = hasInlineId
        ? { anchorLine: endLine, blockId: undefined }
        : consumeTrailingStandaloneBlockId(lines, endLine);
      pushBlock(
        "list-item",
        startLine,
        endLine,
        trailing.anchorLine,
        rawSlice,
        trailing.blockId
      );
      i = trailing.anchorLine + 1;
      continue;
    }

    // 6. Standard Paragraph
    const startLine = i;
    let endLine = i;
    while (endLine + 1 < lines.length && !isBlockStarter(lines, endLine + 1)) {
      if (AI_ID_STANDALONE_RE.test(lines[endLine + 1])) break;
      endLine++;
    }
    const rawSlice = lines.slice(startLine, endLine + 1);
    const hasInlineId = Boolean(
      stripTrailingBlockId(rawSlice.join("\n")).blockId
    );
    const trailing = hasInlineId
      ? { anchorLine: endLine, blockId: undefined }
      : consumeTrailingStandaloneBlockId(lines, endLine);
    pushBlock(
      "paragraph",
      startLine,
      endLine,
      trailing.anchorLine,
      rawSlice,
      trailing.blockId
    );
    i = trailing.anchorLine + 1;
  }

  return blocks;
}

/**
 * Finds the logical block containing `line` (0-indexed), or the nearest preceding block if on a blank line.
 */
export function findBlockAtLine(
  blocks: ParsedBlock[],
  line: number
): ParsedBlock | undefined {
  for (const block of blocks) {
    if (line >= block.startLine && line <= block.anchorLine) {
      return block;
    }
  }
  // If cursor is on an empty line immediately following a block, fall back to nearest block
  let nearest: ParsedBlock | undefined;
  for (const block of blocks) {
    if (block.startLine <= line) {
      nearest = block;
    } else {
      break;
    }
  }
  return nearest;
}

/**
 * Computes exact text and offset insertion coordinates for adding `^blockId` to a block.
 */
export function computeAnchorInsertion(
  content: string,
  block: ParsedBlock,
  blockId: string
): { line: number; ch: number; insertText: string } {
  const lines = content.split(/\r?\n/);
  const targetLine = lines[block.endLine] ?? "";

  if (
    block.type === "code" ||
    block.type === "table" ||
    block.type === "math" ||
    ((block.type === "callout" || block.type === "blockquote") &&
      /^\s*>\s*(?:`{3,}|~{3,}|\$\$)\s*$/.test(targetLine))
  ) {
    const nextLine = lines[block.endLine + 1];
    const needsBlankBefore = block.type === "table";
    const needsBlankAfter = nextLine !== undefined && nextLine.trim() !== "";
    const prefix = needsBlankBefore ? "\n\n" : "\n";
    const suffix = needsBlankAfter ? "\n" : "";
    return {
      line: block.endLine,
      ch: targetLine.length,
      insertText: `${prefix}^${blockId}${suffix}`,
    };
  }

  const trimmedRight = targetLine.replace(/\s+$/, "");
  const hasTrailingSpace = trimmedRight.length < targetLine.length;
  return {
    line: block.endLine,
    ch: targetLine.length,
    insertText: hasTrailingSpace ? `^${blockId}` : ` ^${blockId}`,
  };
}

/**
 * Pure string helper that injects a block ID at the proper position inside Markdown content.
 */
export function applyAnchorInsertionToContent(
  content: string,
  block: ParsedBlock,
  blockId: string
): string {
  const lines = content.split(/\r?\n/);
  const endLineText = lines[block.endLine] ?? "";

  if (
    block.type === "code" ||
    block.type === "table" ||
    block.type === "math" ||
    ((block.type === "callout" || block.type === "blockquote") &&
      /^\s*>\s*(?:`{3,}|~{3,}|\$\$)\s*$/.test(endLineText))
  ) {
    const nextLine = lines[block.endLine + 1];
    const needsBlankAfter = nextLine !== undefined && nextLine.trim() !== "";
    const toInsert =
      block.type === "table" ? ["", `^${blockId}`] : [`^${blockId}`];
    if (needsBlankAfter) {
      toInsert.push("");
    }
    lines.splice(block.endLine + 1, 0, ...toInsert);
  } else {
    lines[block.endLine] = `${endLineText.replace(/\s+$/, "")} ^${blockId}`;
  }
  return lines.join("\n");
}

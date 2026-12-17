import type { TFile } from "obsidian";
import {
  normalizeForFingerprint,
  parseMarkdownBlocks,
} from "../anchor/blockParser";
import type { ParsedBlock } from "../types/models";
import { shortHash } from "../utils/hash";
import { advanceFenceState, FenceState } from "../utils/markdownFence";

export interface NotebookOutput {
  output_type?: string;
  text?: string | string[];
  data?: Record<string, unknown>;
  ename?: string;
  evalue?: string;
}

export interface NotebookCell {
  id?: string;
  cell_type: "markdown" | "code" | "raw" | string;
  source: string | string[];
  outputs?: NotebookOutput[];
  metadata?: Record<string, unknown>;
  execution_count?: number | null;
}

export interface ParsedNotebook {
  cells: NotebookCell[];
  metadata?: Record<string, unknown>;
  nbformat?: number;
  nbformat_minor?: number;
}

export function isNotebookPath(path: string): boolean {
  return path.toLowerCase().endsWith(".ipynb");
}

export function isSupportedStudyFile(file: TFile): boolean {
  const ext = file.extension.toLowerCase();
  return ext === "md" || ext === "ipynb";
}

/**
 * Normalizes a Jupyter cell ID into a safe BlockMind anchor ID (`cell-...`).
 */
export function sanitizeCellAnchorId(rawId: string): string {
  const cleaned = rawId.replace(/[^a-zA-Z0-9_-]/g, "_").trim();
  return cleaned ? `cell-${cleaned}` : "cell-0";
}

export function normalizeCellSource(source: string | string[] | undefined): string {
  if (Array.isArray(source)) {
    return source.join("");
  }
  return typeof source === "string" ? source : "";
}

/**
 * Extracts concise text-only outputs from a code cell while discarding base64 images/HTML.
 */
export function extractNotebookTextOutputs(
  outputs: NotebookOutput[] | undefined,
  maxChars = 500
): string {
  if (!Array.isArray(outputs) || outputs.length === 0) return "";
  const parts: string[] = [];

  for (const out of outputs) {
    if (!out || typeof out !== "object") continue;

    if (out.output_type === "stream" && out.text) {
      const txt = normalizeCellSource(out.text).trim();
      if (txt) parts.push(txt);
    } else if (
      (out.output_type === "execute_result" ||
        out.output_type === "display_data") &&
      out.data &&
      typeof out.data === "object"
    ) {
      const plain = out.data["text/plain"];
      if (plain !== undefined) {
        const txt = normalizeCellSource(plain as string | string[]).trim();
        if (txt && !/^<Figure size\b[^>]*>$/.test(txt)) {
          parts.push(txt);
        }
      }
    } else if (out.output_type === "error") {
      const errLine = `${out.ename || "Error"}: ${out.evalue || ""}`.trim();
      if (errLine) parts.push(errLine);
    }
  }

  const joined = parts.join("\n").trim();
  if (!joined) return "";
  return joined.length > maxChars
    ? joined.slice(0, maxChars).trimEnd() + "\n...(输出已截断)"
    : joined;
}

export function parseNotebookJson(rawJson: string): ParsedNotebook | null {
  if (!rawJson || !rawJson.trim()) return null;
  try {
    const parsed = JSON.parse(rawJson) as Partial<ParsedNotebook>;
    if (!parsed || !Array.isArray(parsed.cells)) {
      return null;
    }
    return {
      cells: parsed.cells,
      metadata: parsed.metadata,
      nbformat: parsed.nbformat,
      nbformat_minor: parsed.nbformat_minor,
    };
  } catch {
    return null;
  }
}

const HEADING_LINE_RE = /^(#{1,6})\s+(.+?)\s*#*\s*$/;

/**
 * Parses `.ipynb` cells into `ParsedBlock[]`, propagating Markdown headings into
 * subsequent code cells so Stage-Base Prefix Forking groups cells cleanly by section.
 */
export function parseNotebookBlocks(rawJson: string): ParsedBlock[] {
  const nb = parseNotebookJson(rawJson);
  if (!nb) return [];

  const blocks: ParsedBlock[] = [];
  const headingStack: Array<{ level: number; text: string }> = [];

  for (let idx = 0; idx < nb.cells.length; idx++) {
    const cell = nb.cells[idx];
    if (!cell) continue;
    const rawSource = normalizeCellSource(cell.source).trim();
    if (!rawSource) continue;

    if (cell.cell_type === "markdown") {
      let fence: FenceState | null = null;
      for (const line of rawSource.split(/\r?\n/)) {
        const adv = advanceFenceState(line, fence);
        fence = adv.next;
        if (adv.isFenceLine || fence !== null) continue;

        const hm = line.match(HEADING_LINE_RE);
        if (!hm) continue;
        const level = hm[1].length;
        const title = hm[2].trim();
        while (
          headingStack.length > 0 &&
          headingStack[headingStack.length - 1].level >= level
        ) {
          headingStack.pop();
        }
        headingStack.push({ level, text: title });
      }
    }

    let cleanText = rawSource;
    let blockType: ParsedBlock["type"] = "paragraph";
    // Compute identity/fingerprint strictly from cell source (excluding volatile execution outputs)
    const sourceForIdentity =
      cell.cell_type === "code" ? `\`\`\`python\n${rawSource}\n\`\`\`` : rawSource;
    const fingerprint = normalizeForFingerprint(sourceForIdentity);
    const contentHash = shortHash(fingerprint || rawSource, 16);

    if (cell.cell_type === "code") {
      blockType = "code";
      const outText = extractNotebookTextOutputs(cell.outputs, 500);
      cleanText = outText
        ? `\`\`\`python\n${rawSource}\n\`\`\`\n> 输出:\n> ${outText.replace(/\n/g, "\n> ")}`
        : `\`\`\`python\n${rawSource}\n\`\`\``;
    } else if (HEADING_LINE_RE.test(rawSource.split(/\r?\n/)[0] || "")) {
      blockType = "heading";
    }

    const blockId = cell.id
      ? sanitizeCellAnchorId(String(cell.id))
      : `cell-idx-${idx}-${shortHash(fingerprint || String(idx), 6)}`;

    blocks.push({
      blockId,
      type: blockType,
      startLine: idx,
      endLine: idx,
      anchorLine: idx,
      text: cleanText,
      cleanText,
      headingPath: headingStack.map((h) => h.text),
      fingerprint,
      contentHash,
    });
  }

  return blocks;
}

/**
 * Converts an `.ipynb` notebook into clean readable Markdown + fenced Python code
 * for BM25 indexing, hierarchical summaries, and LLM stage context.
 */
export function notebookToReadableMarkdown(rawJson: string): string {
  const nb = parseNotebookJson(rawJson);
  if (!nb) return rawJson;

  const chunks: string[] = [];
  for (const cell of nb.cells) {
    if (!cell) continue;
    const src = normalizeCellSource(cell.source).trim();
    if (!src) continue;
    if (cell.cell_type === "code") {
      const outText = extractNotebookTextOutputs(cell.outputs, 400);
      chunks.push(
        outText
          ? `\`\`\`python\n${src}\n\`\`\`\n> 输出:\n> ${outText.replace(/\n/g, "\n> ")}`
          : `\`\`\`python\n${src}\n\`\`\``
      );
    } else {
      chunks.push(src);
    }
  }

  return chunks.join("\n\n");
}

export function parseDocumentBlocks(
  path: string,
  rawContent: string
): ParsedBlock[] {
  if (isNotebookPath(path)) {
    return parseNotebookBlocks(rawContent);
  }
  return parseMarkdownBlocks(rawContent);
}

export function toReadableStudyContent(
  path: string,
  rawContent: string
): string {
  if (isNotebookPath(path)) {
    return notebookToReadableMarkdown(rawContent);
  }
  return rawContent;
}

function toNotebookSourceLines(markdown: string): string[] {
  const lines = markdown.split(/\r?\n/);
  return lines.map((line, i) => (i < lines.length - 1 ? `${line}\n` : line));
}

/**
 * Inserts a distilled Markdown cell immediately after the target cell in `.ipynb` JSON.
 */
export function insertDistilledCellInNotebook(
  rawJson: string,
  targetBlockId: string,
  distilledMarkdown: string
): string {
  let rawObj: Record<string, unknown>;
  try {
    rawObj = JSON.parse(rawJson) as Record<string, unknown>;
  } catch {
    return rawJson;
  }

  const cells = rawObj.cells;
  if (!Array.isArray(cells)) return rawJson;

  let targetIdx = -1;
  for (let i = 0; i < cells.length; i++) {
    const cell = cells[i] as NotebookCell | undefined;
    if (!cell) continue;
    const cid = cell.id ? sanitizeCellAnchorId(String(cell.id)) : "";
    if (cid && cid === targetBlockId) {
      targetIdx = i;
      break;
    }
    if (targetBlockId.startsWith(`cell-idx-${i}-`)) {
      targetIdx = i;
      break;
    }
  }

  const newCell: NotebookCell = {
    cell_type: "markdown",
    id: `bm-${shortHash(`${targetBlockId}:${Date.now()}`, 8)}`,
    metadata: {},
    source: toNotebookSourceLines(distilledMarkdown),
  };

  if (targetIdx >= 0) {
    cells.splice(targetIdx + 1, 0, newCell);
  } else {
    cells.push(newCell);
  }

  // Detect indentation style of original nbformat JSON (1-space common in Jupyter vs 2-space)
  const indentMatch = rawJson.match(/\n( +)"cells":/);
  const indent = indentMatch ? indentMatch[1].length : 1;
  return JSON.stringify(rawObj, null, indent) + "\n";
}

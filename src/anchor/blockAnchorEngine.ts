import { App, MarkdownView, TFile } from "obsidian";
import {
  insertDistilledCellInNotebook,
  isNotebookPath,
  parseDocumentBlocks,
} from "../notebook/notebookParser";
import type {
  ParsedBlock,
  ResolvedBlockAnchor,
  ThreadDocument,
} from "../types/models";
import { generateBlockId } from "../utils/id";
import {
  applyAnchorInsertionToContent,
  computeAnchorInsertion,
  computeTrigramSimilarity,
  parseMarkdownBlocks,
} from "./blockParser";

export interface DocumentThreadResolution {
  blocks: ParsedBlock[];
  attached: ResolvedBlockAnchor[];
  orphaned: ThreadDocument[];
}

const SAME_HEADING_RECOVERY_THRESHOLD = 0.6;
const FINGERPRINT_RECOVERY_THRESHOLD = 0.72;

/**
 * Resolves all persisted threads associated with a source note against its current parsed blocks:
 * 1. Exact `^blockId` match;
 * 2. Fallback trigram fingerprint recovery (same heading path first, then whole doc);
 * 3. Remaining unmatched threads preserved in `orphaned`.
 */
export function resolveThreadsForDocument(
  content: string,
  threads: ThreadDocument[],
  sourcePath = "",
  preparsedBlocks?: ParsedBlock[]
): DocumentThreadResolution {
  const blocks =
    preparsedBlocks ??
    (sourcePath
      ? parseDocumentBlocks(sourcePath, content)
      : parseMarkdownBlocks(content));
  const blockById = new Map<string, ParsedBlock>();
  for (const block of blocks) {
    if (block.blockId) {
      blockById.set(block.blockId, block);
    }
  }

  const grouped = new Map<
    number,
    { block: ParsedBlock; threads: ThreadDocument[]; recovered: boolean }
  >();
  const orphaned: ThreadDocument[] = [];

  for (const thread of threads) {
    let matchedBlock = blockById.get(thread.blockId);
    let recovered = false;

    if (!matchedBlock && blocks.length > 0 && thread.blockFingerprint) {
      const targetHeadingKey = thread.headingPath.join(" > ");
      const sameHeading = blocks.filter(
        (b) => b.headingPath.join(" > ") === targetHeadingKey
      );
      let bestSameHeadingBlock: ParsedBlock | undefined;
      let bestSameHeadingScore = 0;

      for (const candidate of sameHeading) {
        const score = computeTrigramSimilarity(
          candidate.fingerprint,
          thread.blockFingerprint
        );
        if (score > bestSameHeadingScore) {
          bestSameHeadingScore = score;
          bestSameHeadingBlock = candidate;
        }
      }

      if (
        bestSameHeadingBlock &&
        bestSameHeadingScore >= SAME_HEADING_RECOVERY_THRESHOLD
      ) {
        matchedBlock = bestSameHeadingBlock;
        recovered = true;
      } else {
        let bestGlobalBlock: ParsedBlock | undefined;
        let bestGlobalScore = 0;
        for (const candidate of blocks) {
          const score = computeTrigramSimilarity(
            candidate.fingerprint,
            thread.blockFingerprint
          );
          if (score > bestGlobalScore) {
            bestGlobalScore = score;
            bestGlobalBlock = candidate;
          }
        }
        if (
          bestGlobalBlock &&
          bestGlobalScore >= FINGERPRINT_RECOVERY_THRESHOLD
        ) {
          matchedBlock = bestGlobalBlock;
          recovered = true;
        }
      }
    }

    if (!matchedBlock) {
      orphaned.push(thread);
      continue;
    }

    const key = matchedBlock.startLine;
    let bucket = grouped.get(key);
    if (!bucket) {
      bucket = { block: matchedBlock, threads: [], recovered };
      grouped.set(key, bucket);
    } else if (recovered) {
      bucket.recovered = true;
    }
    bucket.threads.push(thread);
  }

  const attached: ResolvedBlockAnchor[] = Array.from(grouped.values())
    .sort((a, b) => a.block.startLine - b.block.startLine)
    .map((bucket) => {
      const sortedThreads = bucket.threads
        .slice()
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
      const isStale = sortedThreads.some(
        (t) => t.blockHash !== bucket.block.contentHash
      );
      return {
        block: bucket.block,
        threads: sortedThreads,
        recoveredByFingerprint: bucket.recovered,
        isStale,
      };
    });

  return { blocks, attached, orphaned };
}

/**
 * Lazily ensures a target block has a `^ai-xxxxxx` anchor in the Markdown file.
 * Does NOT touch the file if the block already carries an ID.
 */
export async function ensureBlockAnchor(
  app: App,
  file: TFile,
  block: ParsedBlock,
  preferredBlockId?: string
): Promise<{ blockId: string; block: ParsedBlock }> {
  const currentContent = await app.vault.read(file);
  const currentBlocks = parseDocumentBlocks(file.path, currentContent);

  // Re-locate target block in live file in case lines shifted since UI opened
  const liveBlock =
    (block.blockId
      ? currentBlocks.find((b) => b.blockId === block.blockId)
      : undefined) ||
    currentBlocks.find(
      (b) =>
        b.startLine === block.startLine && b.contentHash === block.contentHash
    ) ||
    currentBlocks.find((b) => b.contentHash === block.contentHash) ||
    currentBlocks[0];

  const target = liveBlock ?? block;
  if (isNotebookPath(file.path)) {
    const resolvedId = target.blockId || preferredBlockId || `cell-${target.startLine}`;
    return {
      blockId: resolvedId,
      block: { ...target, blockId: resolvedId },
    };
  }
  if (target.blockId) {
    return { blockId: target.blockId, block: target };
  }

  const existingIds = new Set<string>();
  for (const b of currentBlocks) {
    if (b.blockId) existingIds.add(b.blockId);
  }
  const newBlockId = preferredBlockId || generateBlockId(existingIds);

  // Prefer live CodeMirror editor transaction when active on this file to preserve cursor & undo stack
  const activeView = app.workspace.getActiveViewOfType(MarkdownView);
  if (activeView && activeView.file?.path === file.path && activeView.editor) {
    const editor = activeView.editor;
    const editorContent = editor.getValue();
    const editorBlocks = parseMarkdownBlocks(editorContent);
    const editorTarget =
      editorBlocks.find(
        (b) =>
          b.startLine === target.startLine &&
          b.contentHash === target.contentHash
      ) ||
      editorBlocks.find((b) => b.contentHash === target.contentHash) ||
      target;

    if (editorTarget.blockId) {
      return { blockId: editorTarget.blockId, block: editorTarget };
    }

    const insertion = computeAnchorInsertion(
      editorContent,
      editorTarget,
      newBlockId
    );
    editor.replaceRange(
      insertion.insertText,
      { line: insertion.line, ch: insertion.ch },
      { line: insertion.line, ch: insertion.ch }
    );

    const updatedBlocks = parseMarkdownBlocks(editor.getValue());
    const anchored =
      updatedBlocks.find((b) => b.blockId === newBlockId) ?? {
        ...editorTarget,
        blockId: newBlockId,
      };
    return { blockId: newBlockId, block: anchored };
  }

  let updatedContent = currentContent;
  await app.vault.process(file, (raw) => {
    const blocksInProcess = parseMarkdownBlocks(raw);
    const procTarget =
      blocksInProcess.find((b) => b.contentHash === target.contentHash) ??
      target;
    if (procTarget.blockId) {
      updatedContent = raw;
      return raw;
    }
    updatedContent = applyAnchorInsertionToContent(raw, procTarget, newBlockId);
    return updatedContent;
  });

  const updatedBlocks = parseMarkdownBlocks(updatedContent);
  const anchored =
    updatedBlocks.find((b) => b.blockId === newBlockId) ?? {
      ...target,
      blockId: newBlockId,
    };
  return { blockId: anchored.blockId ?? newBlockId, block: anchored };
}

/**
 * Formats distilled learning notes cleanly as either a sub-bullet or collapsible callout.
 */
export function formatDistilledNoteBlock(
  block: ParsedBlock,
  distilledContent: string,
  style: "sub-bullet" | "callout"
): string {
  const cleanLines = distilledContent.trim().split(/\r?\n/);

  if (style === "sub-bullet") {
    const firstLine = block.text.split(/\r?\n/)[0] ?? "";
    const indentMatch = firstLine.match(/^(\s*)/);
    const baseIndent = indentMatch ? indentMatch[1] : "";
    const subIndent =
      block.type === "list-item" ? `${baseIndent}  ` : baseIndent;

    const out: string[] = [];
    for (let i = 0; i < cleanLines.length; i++) {
      const line = cleanLines[i].trimEnd();
      if (i === 0) {
        const cleanedFirst = line.replace(/^\s*[-*+]\s+/, "");
        out.push(`${subIndent}- 💡 **AI 沉淀**：${cleanedFirst}`);
      } else {
        out.push(`${subIndent}  ${line}`);
      }
    }
    return out.join("\n");
  }

  // Collapsible Obsidian callout
  const calloutLines = [
    "> [!note]- 💡 AI 学习沉淀",
    ...cleanLines.map((line) => `> ${line}`),
  ];
  return calloutLines.join("\n");
}

/**
 * Inserts distilled AI learning takeaways directly beneath the anchored block in the source note.
 */
export async function distillToNote(
  app: App,
  file: TFile,
  block: ParsedBlock,
  distilledContent: string,
  style: "sub-bullet" | "callout"
): Promise<void> {
  const formatted = formatDistilledNoteBlock(block, distilledContent, style);

  if (isNotebookPath(file.path)) {
    const cellMarkdown =
      style === "callout" ? formatted : distilledContent.trim();
    await app.vault.process(file, (raw) =>
      insertDistilledCellInNotebook(raw, block.blockId || "", cellMarkdown)
    );
    return;
  }

  const insertPayload = `\n${formatted}`;

  await app.vault.process(file, (raw) => {
    const lines = raw.split(/\r?\n/);
    const blocks = parseMarkdownBlocks(raw);
    const live =
      (block.blockId
        ? blocks.find((b) => b.blockId === block.blockId)
        : undefined) ||
      blocks.find((b) => b.contentHash === block.contentHash) ||
      block;

    const targetLineIdx = Math.min(live.anchorLine, lines.length - 1);
    const before = lines.slice(0, targetLineIdx + 1);
    const after = lines.slice(targetLineIdx + 1);
    return [...before, ...insertPayload.slice(1).split("\n"), ...after].join(
      "\n"
    );
  });
}

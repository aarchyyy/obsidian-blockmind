const CJK_REGEX = /[\u4e00-\u9fff\u3400-\u4dbf\uf900-\ufaff]/g;

/**
 * Estimates LLM token count for mixed CJK + technical English/code text
 * with a conservative +10% safety buffer.
 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  const cjkMatches = text.match(CJK_REGEX);
  const cjkCount = cjkMatches ? cjkMatches.length : 0;
  const otherCount = Math.max(0, text.length - cjkCount);
  const rawEstimate = cjkCount * 0.68 + otherCount / 3.8;
  return Math.max(1, Math.ceil(rawEstimate * 1.1));
}

/**
 * Truncates text cleanly without splitting high/low surrogate pairs,
 * preserving at most approximately `maxTokens`.
 */
export function truncateToTokens(text: string, maxTokens: number): string {
  if (!text || maxTokens <= 0) return "";
  if (estimateTokens(text) <= maxTokens) return text;

  // Binary search character prefix length that fits inside maxTokens
  let low = 0;
  let high = text.length;
  const suffix = "\n...(已按预算截断)";
  const suffixTokens = estimateTokens(suffix);
  const budget = Math.max(1, maxTokens - suffixTokens);

  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (estimateTokens(text.slice(0, mid)) <= budget) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }

  let cut = low;
  // Avoid cutting inside a UTF-16 surrogate pair
  if (cut > 0 && cut < text.length) {
    const code = text.charCodeAt(cut - 1);
    if (code >= 0xd800 && code <= 0xdbff) {
      cut -= 1;
    }
  }

  return text.slice(0, cut).trimEnd() + suffix;
}

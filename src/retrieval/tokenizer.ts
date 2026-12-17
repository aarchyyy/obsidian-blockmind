const IDENTIFIER_RE = /(?:[cC]\+\+|[cC]#|[A-Za-z_][A-Za-z0-9_.-]*[A-Za-z0-9_])/g;
const NUMBER_RE = /[0-9]+(?:\.[0-9]+)?/g;
const CJK_RUN_RE = /[\u4e00-\u9fff\u3400-\u4dbf]+/g;

const EXACT_ID_STOPWORDS = new Set([
  "e-g",
  "i-e",
  "et-al",
  "vs.",
  "etc.",
  "non-null",
  "so-called",
  "README",
  "readme",
  "figure",
  "section",
  "chapter",
  "example",
  "output",
  "return",
]);

function splitIdentifierParts(ident: string): string[] {
  if (ident.toLowerCase() === "c++" || ident.toLowerCase() === "c#") {
    return ["c"];
  }
  const parts: string[] = [];
  // Split on _, -, .
  const rawSegments = ident.split(/[_\-.]+/).filter((s) => s.length > 0);
  for (const seg of rawSegments) {
    // Split camelCase and digit transitions: e.g., Qwen2SdpaAttention -> Qwen, 2, Sdpa, Attention
    const camelParts = seg
      .replace(/([a-z])([A-Z])/g, "$1 $2")
      .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
      .replace(/([A-Za-z])([0-9]+)/g, "$1 $2")
      .replace(/([0-9]+)([A-Za-z])/g, "$1 $2")
      .split(/\s+/);
    for (const p of camelParts) {
      const lower = p.toLowerCase();
      if (lower.length > 0) parts.push(lower);
    }
  }
  return parts;
}

/**
 * Zero-dependency mixed CJK + technical identifier tokenizer.
 * Preserves full identifiers (`postgsu_add_rmsnorm_exact_1536_kernel`) alongside
 * split sub-tokens and CJK unigrams/bigrams.
 */
export function tokenize(text: string): string[] {
  if (!text) return [];
  const tokens: string[] = [];

  // 1. Technical / English identifiers
  let m: RegExpExecArray | null;
  IDENTIFIER_RE.lastIndex = 0;
  while ((m = IDENTIFIER_RE.exec(text)) !== null) {
    const raw = m[0];
    const fullLower = raw.toLowerCase();
    tokens.push(fullLower);
    const subParts = splitIdentifierParts(raw);
    for (const part of subParts) {
      if (part !== fullLower) {
        tokens.push(part);
      }
    }
  }

  // 2. Standalone numbers
  NUMBER_RE.lastIndex = 0;
  while ((m = NUMBER_RE.exec(text)) !== null) {
    tokens.push(m[0]);
  }

  // 3. CJK unigrams + bigrams
  CJK_RUN_RE.lastIndex = 0;
  while ((m = CJK_RUN_RE.exec(text)) !== null) {
    const run = m[0];
    for (let i = 0; i < run.length; i++) {
      tokens.push(run[i]);
      if (i + 1 < run.length) {
        tokens.push(run.slice(i, i + 2));
      }
    }
  }

  return tokens;
}

/**
 * Extracts exact technical symbols (snake_case, camelCase, constants with digits/underscores)
 * for exact-match ranking boosts.
 */
export function extractExactIdentifiers(text: string): string[] {
  if (!text) return [];
  const found = new Set<string>();
  IDENTIFIER_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = IDENTIFIER_RE.exec(text)) !== null) {
    const raw = m[0];
    const lower = raw.toLowerCase();
    if (EXACT_ID_STOPWORDS.has(lower)) continue;
    if (
      lower === "c++" ||
      lower === "c#" ||
      raw.includes("_") ||
      (raw.includes("-") && raw.length >= 4) ||
      /[0-9]/.test(raw) ||
      /[a-z][A-Z]/.test(raw) ||
      raw.length >= 6
    ) {
      found.add(lower);
    }
  }
  return Array.from(found);
}

/**
 * Normalizes a vault-relative path to POSIX forward slashes without leading/trailing slashes.
 */
export function normalizeVaultPath(p: string): string {
  return p
    .replace(/\\/g, "/")
    .replace(/\/+/g, "/")
    .replace(/^\/+/, "")
    .replace(/\/+$/, "");
}

export function dirnamePosix(p: string): string {
  const norm = normalizeVaultPath(p);
  const idx = norm.lastIndexOf("/");
  return idx <= 0 ? "" : norm.slice(0, idx);
}

export function basenamePosix(p: string): string {
  const norm = normalizeVaultPath(p);
  const idx = norm.lastIndexOf("/");
  return idx < 0 ? norm : norm.slice(idx + 1);
}

export function stemPosix(p: string): string {
  const base = basenamePosix(p);
  const dotIdx = base.lastIndexOf(".");
  return dotIdx > 0 ? base.slice(0, dotIdx) : base;
}

export function joinPosix(...parts: string[]): string {
  const cleaned = parts
    .map((part) => normalizeVaultPath(part))
    .filter((part) => part.length > 0);
  return cleaned.join("/");
}

/**
 * Sanitizes a string so it can be safely embedded inside a cross-platform filename.
 */
export function sanitizeFileSegment(input: string, maxLength = 48): string {
  const replaced = input
    .trim()
    .replace(/[\\/:*?"<>|#^\[\]]+/g, "_")
    .replace(/\s+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^[._\s]+|[._\s]+$/g, "");
  let fallback = replaced === "." || replaced === ".." || !replaced ? "untitled" : replaced;
  if (fallback.length > maxLength) {
    let end = maxLength;
    const code = fallback.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) {
      end--;
    }
    fallback = fallback.slice(0, Math.max(1, end)).replace(/[._\s]+$/g, "") || "untitled";
  }
  return fallback;
}

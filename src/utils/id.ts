const ALPHABET = "0123456789abcdefghijklmnopqrstuvwxyz";

function randomBase36(length: number): string {
  let out = "";
  const cryptoObj =
    typeof globalThis !== "undefined" ? globalThis.crypto : undefined;

  if (cryptoObj && typeof cryptoObj.getRandomValues === "function") {
    const buf = new Uint8Array(length);
    cryptoObj.getRandomValues(buf);
    for (let i = 0; i < length; i++) {
      out += ALPHABET[buf[i] % ALPHABET.length];
    }
    return out;
  }

  for (let i = 0; i < length; i++) {
    out += ALPHABET[Math.floor(Math.random() * ALPHABET.length)];
  }
  return out;
}

/**
 * Generates an Obsidian-compatible block ID (`ai-xxxxxx`).
 */
export function generateBlockId(existingIds?: Set<string>): string {
  for (let attempt = 0; attempt < 32; attempt++) {
    const candidate = `ai-${randomBase36(6)}`;
    if (!existingIds || !existingIds.has(candidate)) {
      return candidate;
    }
  }
  return `ai-${randomBase36(8)}`;
}

/**
 * Generates a unique thread ID (`th-xxxxxxxx`).
 */
export function generateThreadId(existingIds?: Set<string>): string {
  for (let attempt = 0; attempt < 32; attempt++) {
    const candidate = `th-${randomBase36(8)}`;
    if (!existingIds || !existingIds.has(candidate)) {
      return candidate;
    }
  }
  return `th-${Date.now().toString(36)}-${randomBase36(4)}`;
}

/**
 * Generates a message ID (`m-<timestamp>-<rand>`).
 */
export function generateMessageId(): string {
  return `m-${Date.now().toString(36)}-${randomBase36(4)}`;
}

/**
 * Generates a unique knowledge card ID (`kc-xxxxxxxx`).
 */
export function generateCardId(existingIds?: Set<string>): string {
  for (let attempt = 0; attempt < 32; attempt++) {
    const candidate = `kc-${randomBase36(8)}`;
    if (!existingIds || !existingIds.has(candidate)) {
      return candidate;
    }
  }
  return `kc-${Date.now().toString(36)}-${randomBase36(4)}`;
}

/**
 * Maps a threadId deterministically to its canonical knowledge cardId so
 * synced vaults never mint duplicate cards for the same thread.
 */
export function deriveCardIdForThread(threadId: string): string {
  const cleaned = threadId.replace(/^th-/, "").replace(/[^a-zA-Z0-9_-]/g, "");
  return cleaned ? `kc-${cleaned}` : generateCardId();
}

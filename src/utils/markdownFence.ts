export interface FenceState {
  char: "`" | "~";
  length: number;
}

/**
 * Advances a CommonMark-compliant fenced code block state machine line by line.
 * Ensures opening backtick fences do not contain backticks in their info string
 * and closing fences match the opening delimiter character with >= length and no trailing text.
 */
export function advanceFenceState(
  line: string,
  current: FenceState | null
): { next: FenceState | null; isFenceLine: boolean } {
  if (current === null) {
    const match = line.match(/^\s*(`{3,}|~{3,})(.*)$/);
    if (!match) {
      return { next: null, isFenceLine: false };
    }
    const marker = match[1];
    const char = marker[0] as "`" | "~";
    const rest = match[2] ?? "";
    if (char === "`" && rest.includes("`")) {
      return { next: null, isFenceLine: false };
    }
    return {
      next: { char, length: marker.length },
      isFenceLine: true,
    };
  }

  const closeMatch = line.match(/^\s*(`{3,}|~{3,})\s*$/);
  if (
    closeMatch &&
    closeMatch[1][0] === current.char &&
    closeMatch[1].length >= current.length
  ) {
    return { next: null, isFenceLine: true };
  }

  return { next: current, isFenceLine: false };
}

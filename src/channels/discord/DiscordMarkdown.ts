const defaultTargetChunkLength = 1900;
const discordHardMaxLength = 2000;

interface FenceState {
  readonly open: boolean;
  readonly header: string;
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function clampUtf16Safe(text: string, maxUnits: number): number {
  if (maxUnits <= 0) return 0;
  if (text.length <= maxUnits) return text.length;
  let end = maxUnits;
  if (isHighSurrogate(text.charCodeAt(end - 1))) {
    end -= 1;
  }
  return end;
}

function scanFenceState(chunk: string, initial: FenceState): FenceState {
  let open = initial.open;
  let header = initial.header;
  const lines = chunk.split("\n");
  for (const line of lines) {
    const trimmed = line.trimStart();
    if (trimmed.startsWith("```")) {
      if (!open) {
        open = true;
        header = trimmed;
      } else if (trimmed === "```" || /^`{3,}\s*$/.test(trimmed)) {
        open = false;
        header = "";
      }
    }
  }
  return { open, header };
}

function chooseSplitIndex(remaining: string, limit: number): number {
  const safeLimit = clampUtf16Safe(remaining, limit);
  if (remaining.length <= safeLimit) return remaining.length;

  const minPreferred = Math.floor(safeLimit * 0.4);
  const paraIdx = remaining.lastIndexOf("\n\n", safeLimit);
  if (paraIdx >= minPreferred) {
    return clampUtf16Safe(remaining, paraIdx + 2);
  }

  const lineIdx = remaining.lastIndexOf("\n", safeLimit);
  if (lineIdx >= minPreferred) {
    return clampUtf16Safe(remaining, lineIdx + 1);
  }

  const spaceIdx = remaining.lastIndexOf(" ", safeLimit);
  if (spaceIdx >= minPreferred) {
    return clampUtf16Safe(remaining, spaceIdx + 1);
  }

  return safeLimit > 0 ? safeLimit : clampUtf16Safe(remaining, 2);
}

/**
 * Splits outbound Discord message content into UTF-16-safe chunks below
 * Discord's 2,000-character limit while preserving fenced code blocks.
 */
export function splitDiscordMessage(
  text: string,
  targetLength = defaultTargetChunkLength,
): string[] {
  const trimmed = text.trim();
  if (!trimmed) return [];

  const effectiveTarget = Math.max(
    100,
    Math.min(discordHardMaxLength - 20, targetLength),
  );

  const chunks: string[] = [];
  let remaining = trimmed;
  let fenceState: FenceState = { open: false, header: "" };

  while (remaining.length > 0) {
    const prefix = fenceState.open ? `${fenceState.header}\n` : "";
    const budget = Math.max(50, effectiveTarget - prefix.length - 4);

    if (prefix.length + remaining.length <= effectiveTarget) {
      const candidate = `${prefix}${remaining}`.trimEnd();
      if (candidate.trim().length > 0) {
        chunks.push(candidate);
      }
      break;
    }

    let splitAt = chooseSplitIndex(remaining, budget);
    if (splitAt <= 0) {
      splitAt = clampUtf16Safe(remaining, budget);
    }

    const rawSlice = remaining.slice(0, splitAt);
    const nextState = scanFenceState(rawSlice, fenceState);

    let chunkBody = `${prefix}${rawSlice}`;
    if (nextState.open) {
      if (!chunkBody.endsWith("\n")) {
        chunkBody += "\n";
      }
      chunkBody += "```";
    }

    const finalized = chunkBody.trimEnd();
    if (
      finalized.trim().length > 0 &&
      finalized !== `${fenceState.header}\n\`\`\`` &&
      finalized !== "```"
    ) {
      chunks.push(finalized);
    }

    remaining = remaining.slice(splitAt).replace(/^\n+/, "");
    fenceState = nextState;
  }

  return chunks;
}

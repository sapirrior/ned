import type { PlatformMarkdownSpec } from "../../contracts/index.ts";

export const discordMarkdownSpec: PlatformMarkdownSpec = {
  platform: "discord",
  max_message_chars: 2000,
  supported_tokens: [
    { name: "Bold", syntax: "**text**" },
    { name: "Italic", syntax: "*text* or _text_" },
    { name: "Underline", syntax: "__text__" },
    { name: "Strikethrough", syntax: "~~text~~" },
    { name: "Spoiler", syntax: "||text||" },
    { name: "Inline code", syntax: "`code`" },
    { name: "Code block", syntax: "```lang\ncode\n```" },
    {
      name: "Headings (H1–H3)",
      syntax: "# H1, ## H2, ### H3",
      notes:
        "Must be at the start of a line followed by a space. H4+ is not supported.",
    },
    {
      name: "Subtext",
      syntax: "-# small muted text",
      notes:
        "Must be at the start of a line followed by a space. Great for footnotes or source notes.",
    },
    {
      name: "Unordered list",
      syntax: "- item or * item",
      notes: "Indent 2 spaces for nested items.",
    },
    { name: "Ordered list", syntax: "1. item" },
    { name: "Blockquote", syntax: "> single line\n>>> multi-line" },
    {
      name: "Masked link",
      syntax: "[Display Text](https://example.com)",
    },
    {
      name: "Suppress link preview",
      syntax: "<https://example.com>",
      notes:
        "Angle brackets prevent Discord from generating an auto-embed preview.",
    },
    { name: "Escape", syntax: "\\symbol" },
  ],
  unsupported_tokens: [
    "Markdown tables (| col | col |) — use bullet lists or labelled lines instead",
    "H4–H6 headings (####, #####, ######)",
    "Horizontal rules (---, ***)",
    "Raw HTML tags (<br>, <div>, <u>, etc.)",
    "Footnote syntax ([^1])",
    "Task checkboxes (- [ ], - [x])",
  ],
  tips: [
    "Wrap secondary/extra URLs in <https://...> or use [Label](<https://...>) if you want to avoid cluttered link preview embeds.",
    "Keep replies scannable for chat; put large tables, datasets, or long reports in workspace/ and send via artifact.",
  ],
};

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

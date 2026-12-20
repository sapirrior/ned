import type { PlatformMarkdownSpec } from "../../contracts/index.ts";

export const telegramMarkdownSpec: PlatformMarkdownSpec = {
  platform: "telegram",
  max_message_chars: 4096,
  supported_tokens: [
    {
      name: "Bold",
      syntax: "*text*",
      notes: "Single asterisk (NOT **text**).",
    },
    { name: "Italic", syntax: "_text_" },
    { name: "Underline", syntax: "__text__" },
    {
      name: "Strikethrough",
      syntax: "~text~",
      notes: "Single tilde.",
    },
    { name: "Spoiler", syntax: "||text||" },
    { name: "Inline code", syntax: "`code`" },
    { name: "Code block", syntax: "```lang\ncode\n```" },
    {
      name: "Blockquote",
      syntax: "> quote line",
      notes: "Use >!expandable quote! for expandable blockquotes.",
    },
    {
      name: "Inline link",
      syntax: "[Display Text](https://example.com)",
      notes: "Escape ')' and '\\' inside the URL.",
    },
    {
      name: "Reserved character escaping",
      syntax: "\\char",
      notes:
        "In MarkdownV2 plain text outside formatting/code blocks, you MUST escape these 18 characters with '\\': _ * [ ] ( ) ~ ` > # + - = | { } . !",
    },
  ],
  unsupported_tokens: [
    "Double-asterisk bold (**text**) — use single *text* instead",
    "Headings (# H1, ## H2, ### H3) — use bold *Heading* on its own line instead",
    "Markdown tables (| col | col |) — use bullet lists or labelled lines instead",
    "Horizontal rules (---, ***)",
    "Raw HTML tags (<br>, <div>, <b>, etc.) when using MarkdownV2",
  ],
  tips: [
    "Always escape literal dots (.), hyphens (-), exclamation marks (!), parentheses (), and # in regular text with a leading backslash (e.g. 'v1\\.0 \\- done\\!').",
    "Keep replies scannable; put large reports, tables, or datasets in workspace/ and send via artifact.",
  ],
};

const defaultTargetChunkLength = 3900;
const telegramHardMaxLength = 4096;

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
  if (end > 0 && isHighSurrogate(text.charCodeAt(end - 1))) {
    end -= 1;
  }
  return end;
}

function updateFenceState(chunk: string, initial: FenceState): FenceState {
  let state = initial;
  const lines = chunk.split(/\r?\n/);
  for (const line of lines) {
    const match = /^\s*```([^\s`]*)/.exec(line);
    if (!match) continue;
    if (!state.open) {
      const lang = match[1] ?? "";
      state = { open: true, header: `\`\`\`${lang}` };
    } else {
      state = { open: false, header: "" };
    }
  }
  return state;
}

function findSplitIndex(remaining: string, maxBodyUnits: number): number {
  if (remaining.length <= maxBodyUnits) {
    return remaining.length;
  }

  const clamped = clampUtf16Safe(remaining, maxBodyUnits);
  const window = remaining.slice(0, clamped);
  const minFloor = Math.floor(clamped * 0.4);

  const paragraphBreak = window.lastIndexOf("\n\n");
  if (paragraphBreak >= minFloor) {
    return paragraphBreak + 2;
  }

  const lineBreak = window.lastIndexOf("\n");
  if (lineBreak >= minFloor) {
    return lineBreak + 1;
  }

  const spaceBreak = window.lastIndexOf(" ");
  if (spaceBreak >= minFloor) {
    return spaceBreak + 1;
  }

  return Math.max(1, clamped);
}

/**
 * Splits a message into Telegram-safe chunks (<= 4096 chars),
 * preserving fenced code blocks and never splitting UTF-16 surrogate pairs.
 */
export function splitTelegramMessage(
  text: string,
  maxLength = defaultTargetChunkLength,
): string[] {
  if (!text || text.trim().length === 0) {
    return [];
  }

  const effectiveLimit = Math.max(
    100,
    Math.min(maxLength, telegramHardMaxLength),
  );
  const chunks: string[] = [];
  let remaining = text;
  let fenceState: FenceState = { open: false, header: "" };

  while (remaining.length > 0) {
    const prefix = fenceState.open ? `${fenceState.header}\n` : "";
    const closingOverhead = 4;
    const maxBody = Math.max(
      1,
      effectiveLimit - prefix.length - closingOverhead,
    );

    if (prefix.length + remaining.length <= effectiveLimit) {
      const combined = `${prefix}${remaining}`;
      if (combined.trim().length > 0) {
        chunks.push(combined);
      }
      break;
    }

    let splitAt = findSplitIndex(remaining, maxBody);
    let body = remaining.slice(0, splitAt);
    if (body.length === 0) {
      splitAt = clampUtf16Safe(remaining, maxBody);
      body = remaining.slice(0, splitAt);
    }

    const nextFenceState = updateFenceState(body, fenceState);
    let chunk = `${prefix}${body}`;
    if (nextFenceState.open) {
      if (!chunk.endsWith("\n")) {
        chunk += "\n";
      }
      chunk += "```";
    }

    if (chunk.trim().length > 0) {
      chunks.push(chunk);
    }

    remaining = remaining.slice(splitAt);
    fenceState = nextFenceState;
  }

  return chunks;
}

/**
 * Escapes all 18 reserved MarkdownV2 characters in plain text.
 */
export function escapeTelegramMarkdownV2(text: string): string {
  return text.replace(/([_*[\]()~`>#+\-=|{}.!\\])/g, "\\$1");
}

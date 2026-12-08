import type { AgentTool, ToolExecutionContext } from "@amaranthic/hernex";
import { z } from "zod";

export interface ReactPayload {
  readonly emoji: string;
  readonly messageText?: string;
  readonly messageId?: string;
}

export interface ReactResult {
  readonly ok: boolean;
  readonly emoji: string;
  readonly matched_message_id?: string;
  readonly matched_preview?: string;
  readonly match_type?: "id" | "exact" | "substring" | "fuzzy";
  readonly error?: string;
}

export type ReactSender = (
  payload: ReactPayload,
) => Promise<ReactResult> | ReactResult;

export interface ReactToolOptions {
  readonly onReact?: ReactSender;
}

export const reactToolInputSchema = z.object({
  emoji: z
    .string()
    .min(1)
    .describe("Emoji to add as a reaction, e.g. '👍', '❤️', or '🔥'."),
  message_text: z
    .string()
    .optional()
    .describe(
      "Text of the message to react to (matched exactly or mostly against recent DM messages).",
    ),
  message_id: z
    .string()
    .optional()
    .describe("Optional Discord message ID if already known."),
});

export type ReactToolInput = z.infer<typeof reactToolInputSchema>;

function bigrams(text: string): Map<string, number> {
  const map = new Map<string, number>();
  if (text.length < 2) {
    if (text.length === 1) map.set(text, 1);
    return map;
  }
  for (let i = 0; i < text.length - 1; i++) {
    const gram = text.slice(i, i + 2);
    map.set(gram, (map.get(gram) ?? 0) + 1);
  }
  return map;
}

export function stringSimilarity(a: string, b: string): number {
  const normA = a.replace(/\s+/g, " ").trim().toLowerCase();
  const normB = b.replace(/\s+/g, " ").trim().toLowerCase();
  if (!normA || !normB) return 0;
  if (normA === normB) return 1;

  const gramsA = bigrams(normA);
  const gramsB = bigrams(normB);
  let intersection = 0;
  let totalA = 0;
  let totalB = 0;

  for (const count of gramsA.values()) totalA += count;
  for (const count of gramsB.values()) totalB += count;

  for (const [gram, countA] of gramsA) {
    const countB = gramsB.get(gram);
    if (countB) {
      intersection += Math.min(countA, countB);
    }
  }

  return (2 * intersection) / (totalA + totalB);
}

export interface MatchableMessage {
  readonly id: string;
  readonly content: string;
}

export interface MatchedMessageResult<T extends MatchableMessage> {
  readonly message: T;
  readonly matchType: "exact" | "substring" | "fuzzy";
}

export function findBestMessageMatch<T extends MatchableMessage>(
  messages: readonly T[],
  query: string,
): MatchedMessageResult<T> | undefined {
  const needle = query.replace(/\s+/g, " ").trim().toLowerCase();
  if (!needle) return undefined;

  for (const msg of messages) {
    const hay = msg.content.replace(/\s+/g, " ").trim().toLowerCase();
    if (hay === needle) {
      return { message: msg, matchType: "exact" };
    }
  }

  for (const msg of messages) {
    const hay = msg.content.replace(/\s+/g, " ").trim().toLowerCase();
    if (hay.includes(needle) || (hay.length >= 6 && needle.includes(hay))) {
      return { message: msg, matchType: "substring" };
    }
  }

  let bestMsg: T | undefined;
  let bestScore = 0;
  for (const msg of messages) {
    const score = stringSimilarity(needle, msg.content);
    if (score > bestScore) {
      bestScore = score;
      bestMsg = msg;
    }
  }

  if (bestMsg && bestScore >= 0.35) {
    return { message: bestMsg, matchType: "fuzzy" };
  }

  return undefined;
}

export function createReactTool(
  options: ReactToolOptions = {},
): AgentTool<typeof reactToolInputSchema, ReactResult> {
  return {
    name: "react",
    description:
      "Add an emoji reaction to a message in the DM chat. " +
      "Provide message_text (matched exactly or mostly against recent messages) or message_id, plus emoji.",
    inputSchema: reactToolInputSchema,

    async execute(
      parameters: ReactToolInput,
      _context: ToolExecutionContext,
    ): Promise<ReactResult> {
      const emoji = parameters.emoji.trim();
      if (!emoji) {
        return {
          ok: false,
          emoji: "",
          error: "emoji must not be empty.",
        };
      }

      if (!parameters.message_id?.trim() && !parameters.message_text?.trim()) {
        return {
          ok: false,
          emoji,
          error: "Provide either message_text or message_id.",
        };
      }

      if (!options.onReact) {
        return {
          ok: false,
          emoji,
          error: "No reaction handler is attached.",
        };
      }

      return await options.onReact({
        emoji,
        messageText: parameters.message_text?.trim() || undefined,
        messageId: parameters.message_id?.trim() || undefined,
      });
    },
  };
}

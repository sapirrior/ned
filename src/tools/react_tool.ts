import type { AgentTool, ToolExecutionContext } from "@amaranthic/hernex";
import { z } from "zod";

export interface react_payload {
  readonly emoji: string;
  readonly message_text?: string;
  readonly message_id?: string;
}

export interface react_result {
  readonly ok: boolean;
  readonly emoji: string;
  readonly matched_message_id?: string;
  readonly matched_preview?: string;
  readonly match_type?: "id" | "exact" | "substring" | "fuzzy";
  readonly error?: string;
}

export type react_sender = (
  payload: react_payload,
) => Promise<react_result> | react_result;

export interface react_tool_options {
  readonly on_react?: react_sender;
}

export const react_tool_input_schema = z.object({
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

export type react_tool_input = z.infer<typeof react_tool_input_schema>;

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

export function string_similarity(a: string, b: string): number {
  const norm_a = a.replace(/\s+/g, " ").trim().toLowerCase();
  const norm_b = b.replace(/\s+/g, " ").trim().toLowerCase();
  if (!norm_a || !norm_b) return 0;
  if (norm_a === norm_b) return 1;

  const grams_a = bigrams(norm_a);
  const grams_b = bigrams(norm_b);
  let intersection = 0;
  let total_a = 0;
  let total_b = 0;

  for (const count of grams_a.values()) total_a += count;
  for (const count of grams_b.values()) total_b += count;

  for (const [gram, count_a] of grams_a) {
    const count_b = grams_b.get(gram);
    if (count_b) {
      intersection += Math.min(count_a, count_b);
    }
  }

  return (2 * intersection) / (total_a + total_b);
}

export interface matchable_message {
  readonly id: string;
  readonly content: string;
}

export interface matched_message_result<T extends matchable_message> {
  readonly message: T;
  readonly match_type: "exact" | "substring" | "fuzzy";
}

export function find_best_message_match<T extends matchable_message>(
  messages: readonly T[],
  query: string,
): matched_message_result<T> | undefined {
  const needle = query.replace(/\s+/g, " ").trim().toLowerCase();
  if (!needle) return undefined;

  for (const msg of messages) {
    const hay = msg.content.replace(/\s+/g, " ").trim().toLowerCase();
    if (hay === needle) {
      return { message: msg, match_type: "exact" };
    }
  }

  for (const msg of messages) {
    const hay = msg.content.replace(/\s+/g, " ").trim().toLowerCase();
    if (hay.includes(needle) || (hay.length >= 6 && needle.includes(hay))) {
      return { message: msg, match_type: "substring" };
    }
  }

  let best_msg: T | undefined;
  let best_score = 0;
  for (const msg of messages) {
    const score = string_similarity(needle, msg.content);
    if (score > best_score) {
      best_score = score;
      best_msg = msg;
    }
  }

  if (best_msg && best_score >= 0.35) {
    return { message: best_msg, match_type: "fuzzy" };
  }

  return undefined;
}

export function create_react_tool(
  options: react_tool_options = {},
): AgentTool<typeof react_tool_input_schema, react_result> {
  return {
    name: "react",
    description:
      "Add an emoji reaction to a message in the DM chat. " +
      "Provide message_text (matched exactly or mostly against recent messages) or message_id, plus emoji.",
    inputSchema: react_tool_input_schema,

    async execute(
      parameters: react_tool_input,
      _context: ToolExecutionContext,
    ): Promise<react_result> {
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

      if (!options.on_react) {
        return {
          ok: false,
          emoji,
          error: "No reaction handler is attached.",
        };
      }

      return await options.on_react({
        emoji,
        message_text: parameters.message_text?.trim() || undefined,
        message_id: parameters.message_id?.trim() || undefined,
      });
    },
  };
}

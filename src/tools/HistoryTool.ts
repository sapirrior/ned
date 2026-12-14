import type { AgentTool, ToolExecutionContext } from "@amaranthic/hernex";
import { z } from "zod";
import type {
  HistoryMessage,
  HistorySearchResult,
  HistoryStore,
} from "../history/index.ts";

export const historyToolInputSchema = z.object({
  action: z.enum(["search", "read"]),
  query: z
    .string()
    .optional()
    .describe("Keyword or phrase to search when action is search."),
  start_id: z
    .number()
    .int()
    .positive()
    .optional()
    .describe("Starting message index number when action is read."),
  end_id: z
    .number()
    .int()
    .positive()
    .optional()
    .describe("Ending message index number when action is read."),
  around_id: z
    .number()
    .int()
    .positive()
    .optional()
    .describe("Center message index number to read surrounding context."),
  limit: z
    .number()
    .int()
    .positive()
    .max(50)
    .optional()
    .describe("Maximum number of messages to return."),
});

export type HistoryToolInput = z.infer<typeof historyToolInputSchema>;

export interface HistoryToolOutput {
  readonly ok: boolean;
  readonly action: "search" | "read";
  readonly total_messages: number;
  readonly results: readonly (HistoryMessage | HistorySearchResult)[];
  readonly error?: string;
}

export function createHistoryTool(
  store: HistoryStore,
): AgentTool<typeof historyToolInputSchema, HistoryToolOutput> {
  return {
    name: "history",
    description:
      "Search or read past user and assistant messages from the read-only SQLite conversation archive. " +
      "Every message has a sequential integer id. Use action 'search' with query (default limit 10, max 50) to find relevant ids, " +
      "then action 'read' with around_id, start_id/end_id range, or omit ids for the most recent messages (default limit 20, max 50).",
    inputSchema: historyToolInputSchema,

    async execute(
      parameters: HistoryToolInput,
      _context: ToolExecutionContext,
    ): Promise<HistoryToolOutput> {
      const totalMessages = store.count();

      if (parameters.action === "search") {
        const query = parameters.query?.trim() ?? "";
        if (!query) {
          return {
            ok: false,
            action: "search",
            total_messages: totalMessages,
            results: [],
            error: "search requires a non-empty query.",
          };
        }
        const results = store.search(query, parameters.limit ?? 10);
        return {
          ok: true,
          action: "search",
          total_messages: totalMessages,
          results,
        };
      }

      const results = store.readRange({
        startId: parameters.start_id,
        endId: parameters.end_id,
        aroundId: parameters.around_id,
        limit: parameters.limit ?? 20,
      });

      return {
        ok: true,
        action: "read",
        total_messages: totalMessages,
        results,
      };
    },
  };
}

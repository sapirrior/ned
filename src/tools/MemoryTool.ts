import type { AgentTool, ToolExecutionContext } from "@amaranthic/hernex";
import { z } from "zod";
import type {
  MemoryMessage,
  MemorySearchResult,
  MemoryStore,
} from "../memory/index.ts";

export const memoryToolInputSchema = z.object({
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

export type MemoryToolInput = z.infer<typeof memoryToolInputSchema>;

export interface MemoryToolOutput {
  readonly ok: boolean;
  readonly action: "search" | "read";
  readonly total_messages: number;
  readonly results: readonly (MemoryMessage | MemorySearchResult)[];
  readonly error?: string;
}

/**
 * Read-only SQLite FTS5 memory tool backed by `memory.db`.
 */
export function createMemoryTool(
  store: MemoryStore,
): AgentTool<typeof memoryToolInputSchema, MemoryToolOutput> {
  return {
    name: "memory",
    description:
      "Search or read past user and assistant messages from the read-only SQLite memory archive (memory.db). " +
      "Every message has a sequential integer id. Use action 'search' with query (default limit 10, max 50) to find relevant ids, " +
      "then action 'read' with around_id, start_id/end_id range, or omit ids for the most recent messages (default limit 20, max 50).",
    inputSchema: memoryToolInputSchema,

    async execute(
      parameters: MemoryToolInput,
      _context: ToolExecutionContext,
    ): Promise<MemoryToolOutput> {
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

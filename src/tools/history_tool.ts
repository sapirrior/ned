import type { AgentTool, ToolExecutionContext } from "@amaranthic/hernex";
import { z } from "zod";
import type {
  history_message,
  history_search_result,
  history_store,
} from "../history/index.ts";

export const history_tool_input_schema = z.object({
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

export type history_tool_input = z.infer<typeof history_tool_input_schema>;

export interface history_tool_output {
  readonly ok: boolean;
  readonly action: "search" | "read";
  readonly total_messages: number;
  readonly results: readonly (history_message | history_search_result)[];
  readonly error?: string;
}

export function create_history_tool(
  store: history_store,
): AgentTool<typeof history_tool_input_schema, history_tool_output> {
  return {
    name: "history",
    description:
      "Search or read past user and assistant messages from history.db (read-only). " +
      "Every message has a sequential index id. Use action 'search' with a query, " +
      "or action 'read' with start_id/end_id/around_id (or omit ids for most recent messages).",
    inputSchema: history_tool_input_schema,

    async execute(
      parameters: history_tool_input,
      _context: ToolExecutionContext,
    ): Promise<history_tool_output> {
      const total_messages = store.count();

      if (parameters.action === "search") {
        const query = parameters.query?.trim() ?? "";
        if (!query) {
          return {
            ok: false,
            action: "search",
            total_messages,
            results: [],
            error: "search requires a non-empty query.",
          };
        }
        const results = store.search(query, parameters.limit ?? 10);
        return {
          ok: true,
          action: "search",
          total_messages,
          results,
        };
      }

      const results = store.read_range({
        start_id: parameters.start_id,
        end_id: parameters.end_id,
        around_id: parameters.around_id,
        limit: parameters.limit ?? 20,
      });

      return {
        ok: true,
        action: "read",
        total_messages,
        results,
      };
    },
  };
}

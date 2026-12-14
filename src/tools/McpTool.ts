import type { AgentTool, ToolExecutionContext } from "@amaranthic/hernex";
import { z } from "zod";
import type { TrustGate } from "../automod/index.ts";
import type {
  McpManager,
  McpRemoteToolSummary,
  McpSearchMatch,
  McpServerSummary,
} from "../mcp/index.ts";

export const mcpToolInputSchema = z.object({
  action: z.enum(["list_mcps", "search_mcp", "list_tools_mcp", "run_mcp"]),
  query: z
    .string()
    .optional()
    .describe(
      "Search query for `search_mcp` (fuzzy matches server id and description).",
    ),
  limit: z
    .number()
    .int()
    .min(1)
    .max(50)
    .optional()
    .describe("Maximum results to return for `search_mcp` (default 10)."),
  server_id: z
    .string()
    .optional()
    .describe(
      "Configured MCP server ID (required for `list_tools_mcp` and `run_mcp`).",
    ),
  tool_name: z
    .string()
    .optional()
    .describe("Remote tool name on the MCP server (required for `run_mcp`)."),
  arguments: z
    .record(z.string(), z.unknown())
    .optional()
    .describe("JSON arguments object for `run_mcp`."),
});

export type McpToolInput = z.infer<typeof mcpToolInputSchema>;

export interface McpToolOptions {
  readonly mcpManager: McpManager;
  readonly trustGate: TrustGate;
}

export interface McpToolOutput {
  readonly ok: boolean;
  readonly action: McpToolInput["action"];
  readonly servers?: readonly (McpServerSummary | McpSearchMatch)[];
  readonly server_id?: string;
  readonly tools?: readonly McpRemoteToolSummary[];
  readonly tool_name?: string;
  readonly is_error?: boolean;
  readonly text?: string;
  readonly truncated?: boolean;
  readonly non_text_items?: number;
  readonly structured_content?: unknown;
  readonly needs_confirmation?: boolean;
  readonly approval_id?: string;
  readonly guidance?: string;
  readonly error?: string;
}

export function createMcpTool(
  options: McpToolOptions,
): AgentTool<typeof mcpToolInputSchema, McpToolOutput> {
  return {
    name: "mcp",
    description:
      "Discover and run configured Streamable HTTP MCP servers ('list_mcps', 'search_mcp', 'list_tools_mcp', 'run_mcp'). " +
      "Remote MCP tools are never registered as top-level tools—always invoke them via action 'run_mcp' with server_id, tool_name, and arguments. " +
      "run_mcp is gated by TrustGate/Automod; if it returns needs_confirmation: true, stop, explain the exact action and target to the owner, wait for explicit confirmation, and retry that exact operation only.",
    inputSchema: mcpToolInputSchema,
    execute: async (
      args: McpToolInput,
      context: ToolExecutionContext,
    ): Promise<McpToolOutput> => {
      try {
        if (args.action === "list_mcps") {
          const servers = await options.mcpManager.listServers();
          return {
            ok: true,
            action: args.action,
            servers,
          };
        }

        if (args.action === "search_mcp") {
          const query = args.query?.trim();
          if (!query) {
            return {
              ok: false,
              action: args.action,
              error: "query is required for search_mcp.",
            };
          }
          const servers = await options.mcpManager.searchServers(
            query,
            args.limit ?? 10,
          );
          return {
            ok: true,
            action: args.action,
            servers,
          };
        }

        const serverId = args.server_id?.trim();
        if (!serverId) {
          return {
            ok: false,
            action: args.action,
            error: `server_id is required for ${args.action}.`,
          };
        }

        if (args.action === "list_tools_mcp") {
          const listed = await options.mcpManager.listTools(serverId, {
            signal: context.abortSignal,
          });
          return {
            ok: true,
            action: args.action,
            server_id: listed.serverId,
            tools: listed.tools,
            guidance:
              "Remote MCP tools are not top-level tools. Invoke them via mcp(action='run_mcp', server_id, tool_name, arguments).",
          };
        }

        const toolName = args.tool_name?.trim();
        if (!toolName) {
          return {
            ok: false,
            action: args.action,
            server_id: serverId,
            error: "tool_name is required for run_mcp.",
          };
        }

        const auth = await options.trustGate.authorizeMcpCall({
          serverId,
          toolName,
          arguments: args.arguments,
          signal: context.abortSignal,
        });

        if (!auth.allowed) {
          return {
            ok: false,
            action: args.action,
            server_id: serverId,
            tool_name: toolName,
            needs_confirmation: auth.needsConfirmation,
            ...(auth.approvalId ? { approval_id: auth.approvalId } : {}),
            error: auth.reason,
            ...(auth.needsConfirmation
              ? {
                  guidance:
                    "Do not retry yet. Ask the owner explicitly to confirm this exact MCP action and target (e.g., reply 'do it' or 'yes'). If running inside a background worker, call worker_report with action 'ask'.",
                }
              : auth.alreadyClaimed
                ? {
                    guidance:
                      "This approval or confirmation was already claimed or expired. Do not retry automatically; verify whether the earlier call already succeeded or ask the owner for fresh confirmation if another run is intended.",
                  }
                : !auth.unconfigured
                  ? {
                      guidance:
                        "You may retry once if this looks like a transient Automod schema or timeout error, but do not retry many times—report the failure if it persists.",
                    }
                  : {}),
          };
        }

        const result = await options.mcpManager.callTool(
          serverId,
          toolName,
          args.arguments,
          { signal: context.abortSignal },
        );

        return {
          ok: !result.isError,
          action: args.action,
          server_id: result.serverId,
          tool_name: result.toolName,
          is_error: result.isError,
          text: result.text,
          truncated: result.truncated,
          non_text_items: result.nonTextItems,
          ...(result.structuredContent !== undefined
            ? { structured_content: result.structuredContent }
            : {}),
          ...(result.isError
            ? { error: result.text || "Remote MCP tool returned an error." }
            : {}),
        };
      } catch (err) {
        return {
          ok: false,
          action: args.action,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    },
  };
}

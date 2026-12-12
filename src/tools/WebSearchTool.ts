import type { AgentTool, ToolExecutionContext } from "@amaranthic/hernex";
import { z } from "zod";
import {
  createWebSearchAccess,
  type WebSearchAccess,
  type WebSearchProviderId,
  type WebSearchResultItem,
} from "../utils/index.ts";

export const webSearchInputSchema = z.object({
  query: z
    .string()
    .min(1, "Search query cannot be empty.")
    .describe("The search query terms to find on the web."),
  limit: z
    .number()
    .int()
    .min(1)
    .max(25)
    .optional()
    .describe(
      "Maximum number of search results to return (1-25, default: 10).",
    ),
  offset: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe(
      "Pagination offset index for results (e.g. 0 for first page, 10 for second page).",
    ),
  time: z
    .enum(["all", "day", "week", "month", "year"])
    .optional()
    .describe(
      "Time range filter for results: 'day' (past 24h), 'week' (past 7 days), 'month', 'year', or 'all'.",
    ),
  allowedDomains: z
    .array(z.string())
    .optional()
    .describe(
      "Optional whitelist of domain names to restrict results to (e.g. ['github.com', 'wikipedia.org']).",
    ),
  blockedDomains: z
    .array(z.string())
    .optional()
    .describe("Optional blacklist of domain names to exclude from results."),
});

export type WebSearchToolInput = z.infer<typeof webSearchInputSchema>;

export interface WebSearchToolOptions {
  readonly access?: WebSearchAccess;
}

export interface WebSearchToolOutput {
  readonly query: string;
  readonly provider?: WebSearchProviderId;
  readonly results: readonly WebSearchResultItem[];
  readonly totalResults: number;
  readonly offset: number;
  readonly nextOffset?: number;
  readonly hasNextPage: boolean;
  readonly cached: boolean;
  readonly durationMs: number;
  readonly content: string;
}

function formatResultsMarkdown(
  query: string,
  provider: WebSearchProviderId,
  results: readonly WebSearchResultItem[],
  offset: number,
  hasNextPage: boolean,
  nextOffset: number | undefined,
): string {
  if (results.length === 0) {
    return `No web search results found for "${query}" (provider: ${provider}).`;
  }

  const lines: string[] = [
    `## Web Search Results for "${query}"`,
    `_Provider: ${provider} | Showing ${results.length} result(s) starting at offset ${offset}_`,
    "",
  ];

  for (let i = 0; i < results.length; i++) {
    const item = results[i]!;
    const rank = offset + i + 1;
    const dateSuffix = item.publishedAt
      ? ` (${item.publishedAt.slice(0, 10)})`
      : "";
    lines.push(`${rank}. **[${item.title}](${item.url})**${dateSuffix}`);
    if (item.snippet) {
      lines.push(`   ${item.snippet}`);
    }
    lines.push("");
  }

  if (hasNextPage && nextOffset !== undefined) {
    lines.push(
      `_More results available: call \`webSearch\` with \`offset: ${nextOffset}\`._`,
    );
  }

  return lines.join("\n").trim();
}

export function createWebSearchTool(
  options: WebSearchToolOptions = {},
): AgentTool<typeof webSearchInputSchema, WebSearchToolOutput> {
  const access = options.access ?? createWebSearchAccess();

  return {
    name: "webSearch",
    description:
      "Search the public web for up-to-date information, documentation, news, and links. Supports pagination (`limit`, `offset`), time range (`time`), and domain filters (`allowedDomains`, `blockedDomains`). Use `webFetch` afterward to read full page content from a specific URL.",
    inputSchema: webSearchInputSchema,
    execute: async (
      args: WebSearchToolInput,
      context: ToolExecutionContext,
    ): Promise<WebSearchToolOutput> => {
      const startMs = Date.now();
      try {
        const result = await access.search(
          {
            query: args.query,
            limit: args.limit,
            offset: args.offset,
            time: args.time,
            allowedDomains: args.allowedDomains,
            blockedDomains: args.blockedDomains,
          },
          context.abortSignal,
        );

        return {
          ...result,
          content: formatResultsMarkdown(
            result.query,
            result.provider,
            result.results,
            result.offset,
            result.hasNextPage,
            result.nextOffset,
          ),
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          query: args.query,
          results: [],
          totalResults: 0,
          offset: Math.max(0, Math.floor(args.offset ?? 0)),
          hasNextPage: false,
          cached: false,
          durationMs: Math.max(0, Date.now() - startMs),
          content:
            `## Web Search Error\n\n` +
            `Failed to retrieve search results for "${args.query}": ${message}\n\n` +
            `_Suggestion: Try rewording the query, removing restrictive filters, or using \`webFetch\` if you already have a specific URL._`,
        };
      }
    },
  };
}

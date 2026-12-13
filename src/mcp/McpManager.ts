import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { logger } from "../utils/index.ts";
import {
  McpConfigStore,
  type McpServerConfig,
  type McpServerRuntimeConfig,
  type McpServerSummary,
  resolveMcpServerRuntimeConfig,
} from "./McpConfigStore.ts";

export interface McpSearchMatch extends McpServerSummary {
  readonly score: number;
}

export interface McpRemoteToolSummary {
  readonly name: string;
  readonly description?: string;
  readonly inputSchema: Record<string, unknown>;
  readonly annotations?: {
    readonly title?: string;
    readonly readOnlyHint?: boolean;
    readonly destructiveHint?: boolean;
    readonly idempotentHint?: boolean;
    readonly openWorldHint?: boolean;
  };
}

export interface McpListToolsResult {
  readonly serverId: string;
  readonly tools: readonly McpRemoteToolSummary[];
}

export interface McpCallToolResult {
  readonly serverId: string;
  readonly toolName: string;
  readonly isError: boolean;
  readonly text: string;
  readonly truncated: boolean;
  readonly structuredContent?: unknown;
  readonly nonTextItems: number;
}

export interface McpConnectedClient {
  listTools(
    params?: { readonly cursor?: string },
    options?: { readonly signal?: AbortSignal; readonly timeout?: number },
  ): Promise<{
    readonly tools: readonly {
      readonly name: string;
      readonly description?: string;
      readonly inputSchema: Record<string, unknown>;
      readonly annotations?: McpRemoteToolSummary["annotations"];
    }[];
    readonly nextCursor?: string;
  }>;
  callTool(
    params: {
      readonly name: string;
      readonly arguments?: Record<string, unknown>;
    },
    resultSchema?: undefined,
    options?: { readonly signal?: AbortSignal; readonly timeout?: number },
  ): Promise<{
    readonly content?: readonly Record<string, unknown>[];
    readonly structuredContent?: unknown;
    readonly isError?: boolean;
  }>;
  close(): Promise<void>;
}

export type McpClientConnector = (
  runtime: McpServerRuntimeConfig,
) => Promise<McpConnectedClient>;

export interface McpManagerOptions {
  readonly homeDir: string;
  readonly configStore?: McpConfigStore;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly connector?: McpClientConnector;
  readonly defaultTimeoutMs?: number;
  readonly maxOutputChars?: number;
  readonly maxToolPages?: number;
}

const defaultMcpTimeoutMs = 60_000;
const defaultMcpMaxOutputChars = 50_000;
const defaultMaxToolPages = 20;
const toolCacheTtlMs = 30 * 60 * 1000;

function normalizeText(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function isSubsequence(needle: string, haystack: string): boolean {
  let ni = 0;
  for (let hi = 0; hi < haystack.length && ni < needle.length; hi++) {
    if (haystack[hi] === needle[ni]) ni++;
  }
  return ni === needle.length;
}

function levenshtein(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;

  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    const curr = new Array<number>(n + 1);
    curr[0] = i;
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(
        (prev[j] ?? 0) + 1,
        (curr[j - 1] ?? 0) + 1,
        (prev[j - 1] ?? 0) + cost,
      );
    }
    prev = curr;
  }
  return prev[n] ?? 0;
}

function scoreServerMatch(query: string, server: McpServerSummary): number {
  const normalizedQuery = normalizeText(query);
  if (!normalizedQuery) return 0;

  const idNorm = normalizeText(server.id);
  const descNorm = normalizeText(server.description);
  const queryTokens = normalizedQuery.split(" ").filter(Boolean);
  const hayTokens = `${idNorm} ${descNorm}`.split(" ").filter(Boolean);

  let score = 0;
  if (idNorm === normalizedQuery) score += 120;
  else if (idNorm.includes(normalizedQuery)) score += 80;
  else if (descNorm.includes(normalizedQuery)) score += 50;

  for (const qt of queryTokens) {
    if (idNorm.includes(qt)) {
      score += 25;
      continue;
    }
    if (descNorm.includes(qt)) {
      score += 15;
      continue;
    }
    if (qt.length >= 3 && isSubsequence(qt, idNorm.replace(/\s+/g, ""))) {
      score += 10;
      continue;
    }
    let bestDistance = Infinity;
    for (const ht of hayTokens) {
      if (Math.abs(ht.length - qt.length) > 2) continue;
      bestDistance = Math.min(bestDistance, levenshtein(qt, ht));
    }
    if (qt.length >= 3 && bestDistance <= 2) {
      score += bestDistance === 1 ? 12 : 6;
    }
  }

  return score;
}

async function defaultStreamableHttpConnector(
  runtime: McpServerRuntimeConfig,
): Promise<McpConnectedClient> {
  const client = new Client(
    { name: "ned", version: "0.1.3" },
    { capabilities: {} },
  );

  const hasHeaders = Object.keys(runtime.headers).length > 0;
  const transport = new StreamableHTTPClientTransport(
    new URL(runtime.url),
    hasHeaders ? { requestInit: { headers: runtime.headers } } : undefined,
  );

  await client.connect(transport);

  return {
    listTools: (params, options) =>
      client.listTools(params, options) as ReturnType<
        McpConnectedClient["listTools"]
      >,
    callTool: (params, _resultSchema, options) =>
      client.callTool(params, undefined, options) as ReturnType<
        McpConnectedClient["callTool"]
      >,
    close: async () => {
      await client.close().catch(() => {});
      await transport.close().catch(() => {});
    },
  };
}

function summarizeContentItem(item: Record<string, unknown>): {
  readonly text?: string;
  readonly isNonText: boolean;
} {
  const type = typeof item.type === "string" ? item.type : "unknown";
  if (type === "text" && typeof item.text === "string") {
    return { text: item.text, isNonText: false };
  }
  if (type === "image" || type === "audio") {
    const mimeType =
      typeof item.mimeType === "string" ? item.mimeType : "unknown";
    return { text: `[${type}: ${mimeType}]`, isNonText: true };
  }
  if (type === "resource_link") {
    const uri = typeof item.uri === "string" ? item.uri : "";
    const name = typeof item.name === "string" ? item.name : uri;
    return {
      text: `[resource_link: ${name}${uri && name !== uri ? ` (${uri})` : ""}]`,
      isNonText: true,
    };
  }
  if (
    type === "resource" &&
    item.resource &&
    typeof item.resource === "object"
  ) {
    const res = item.resource as Record<string, unknown>;
    const uri = typeof res.uri === "string" ? res.uri : "resource";
    if (typeof res.text === "string") {
      return { text: `[resource ${uri}]\n${res.text}`, isNonText: false };
    }
    const mimeType = typeof res.mimeType === "string" ? res.mimeType : "binary";
    return { text: `[resource ${uri}: ${mimeType}]`, isNonText: true };
  }

  return { text: JSON.stringify(item), isNonText: true };
}

/**
 * Manages Streamable HTTP MCP server discovery, tool listing, and tool execution.
 */
export class McpManager {
  private readonly configStore: McpConfigStore;
  private readonly env: Readonly<Record<string, string | undefined>>;
  private readonly connector: McpClientConnector;
  private readonly defaultTimeoutMs: number;
  private readonly maxOutputChars: number;
  private readonly maxToolPages: number;
  private readonly toolCache = new Map<
    string,
    {
      readonly fetchedAtMs: number;
      readonly tools: readonly McpRemoteToolSummary[];
    }
  >();

  constructor(options: McpManagerOptions) {
    this.configStore =
      options.configStore ?? new McpConfigStore(options.homeDir);
    this.env = options.env ?? process.env;
    this.connector = options.connector ?? defaultStreamableHttpConnector;
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? defaultMcpTimeoutMs;
    this.maxOutputChars = options.maxOutputChars ?? defaultMcpMaxOutputChars;
    this.maxToolPages = options.maxToolPages ?? defaultMaxToolPages;
  }

  async listServers(): Promise<readonly McpServerSummary[]> {
    return this.configStore.listSummaries();
  }

  async searchServers(
    query: string,
    limit = 10,
  ): Promise<readonly McpSearchMatch[]> {
    const servers = await this.listServers();
    const boundedLimit = Math.max(1, Math.min(50, limit));
    const scored: McpSearchMatch[] = [];

    for (const server of servers) {
      const score = scoreServerMatch(query, server);
      if (score > 0) {
        scored.push({ ...server, score });
      }
    }

    scored.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
    return scored.slice(0, boundedLimit);
  }

  async listTools(
    serverId: string,
    options?: { readonly signal?: AbortSignal },
  ): Promise<McpListToolsResult> {
    const server = await this.requireEnabledServer(serverId);
    const runtime = resolveMcpServerRuntimeConfig(server, this.env);
    const timeout = runtime.timeoutMs ?? this.defaultTimeoutMs;

    logger.debug(`Listing tools for MCP server "${server.id}"`, {
      subsystem: "mcp",
    });

    const client = await this.connector(runtime);
    try {
      const tools: McpRemoteToolSummary[] = [];
      let cursor: string | undefined;

      for (let page = 0; page < this.maxToolPages; page++) {
        const response = await client.listTools(
          cursor ? { cursor } : undefined,
          { signal: options?.signal, timeout },
        );

        for (const tool of response.tools) {
          tools.push({
            name: tool.name,
            description: tool.description,
            inputSchema: tool.inputSchema,
            annotations: tool.annotations,
          });
        }

        if (!response.nextCursor) break;
        cursor = response.nextCursor;
      }

      this.toolCache.set(server.id, {
        fetchedAtMs: Date.now(),
        tools,
      });

      return { serverId: server.id, tools };
    } finally {
      await client.close();
    }
  }

  async getToolDefinition(
    serverId: string,
    toolName: string,
    options?: { readonly signal?: AbortSignal },
  ): Promise<McpRemoteToolSummary | undefined> {
    const normalizedServerId = serverId.trim();
    const cached = this.toolCache.get(normalizedServerId);
    if (cached && Date.now() - cached.fetchedAtMs < toolCacheTtlMs) {
      const match = cached.tools.find((tool) => tool.name === toolName);
      if (match) return match;
    }

    const listed = await this.listTools(normalizedServerId, options);
    return listed.tools.find((tool) => tool.name === toolName);
  }

  async callTool(
    serverId: string,
    toolName: string,
    args?: Record<string, unknown>,
    options?: { readonly signal?: AbortSignal },
  ): Promise<McpCallToolResult> {
    const server = await this.requireEnabledServer(serverId);
    const runtime = resolveMcpServerRuntimeConfig(server, this.env);
    const timeout = runtime.timeoutMs ?? this.defaultTimeoutMs;

    logger.info(`Running MCP tool "${toolName}" on "${server.id}"`, {
      subsystem: "mcp",
    });

    const client = await this.connector(runtime);
    try {
      const response = await client.callTool(
        { name: toolName, arguments: args ?? {} },
        undefined,
        { signal: options?.signal, timeout },
      );

      const parts: string[] = [];
      let nonTextItems = 0;

      for (const item of response.content ?? []) {
        const summarized = summarizeContentItem(item);
        if (summarized.isNonText) nonTextItems++;
        if (summarized.text) parts.push(summarized.text);
      }

      const structuredJson =
        response.structuredContent !== undefined
          ? JSON.stringify(response.structuredContent, null, 2)
          : undefined;

      let rawText = parts.join("\n\n").trim();
      if (!rawText && structuredJson !== undefined) {
        rawText = structuredJson;
      }

      let truncated = false;
      if (rawText.length > this.maxOutputChars) {
        rawText = `${rawText.slice(0, this.maxOutputChars)}\n...[truncated]`;
        truncated = true;
      }

      const includeStructured =
        structuredJson !== undefined &&
        !truncated &&
        rawText.length + structuredJson.length <= this.maxOutputChars;
      if (structuredJson !== undefined && !includeStructured) {
        truncated = true;
      }

      return {
        serverId: server.id,
        toolName,
        isError: Boolean(response.isError),
        text: rawText,
        truncated,
        ...(includeStructured
          ? { structuredContent: response.structuredContent }
          : {}),
        nonTextItems,
      };
    } finally {
      await client.close();
    }
  }

  private async requireEnabledServer(
    serverId: string,
  ): Promise<McpServerConfig> {
    const normalizedId = serverId.trim();
    if (!normalizedId) {
      throw new Error("server_id must not be empty");
    }

    const servers = await this.configStore.load();
    const server = servers.find((s) => s.id === normalizedId);
    if (!server) {
      throw new Error(
        `MCP server "${normalizedId}" is not configured in ${this.configStore.configPath}`,
      );
    }
    if (!server.enabled) {
      throw new Error(`MCP server "${normalizedId}" is disabled`);
    }

    return server;
  }
}

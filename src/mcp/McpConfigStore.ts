import { readFile } from "node:fs/promises";
import { z } from "zod";

export type McpTransportType = "streamable-http" | "http";

export interface McpServerConfig {
  readonly id: string;
  readonly type: McpTransportType;
  readonly url: string;
  readonly description: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly enabled: boolean;
  readonly timeoutMs?: number;
}

export interface McpServerSummary {
  readonly id: string;
  readonly type: McpTransportType;
  readonly description: string;
  readonly enabled: boolean;
  readonly hasHeaders: boolean;
}

export interface McpServerRuntimeConfig {
  readonly id: string;
  readonly type: McpTransportType;
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly timeoutMs?: number;
}

const mcpServerEntrySchema = z
  .object({
    type: z.enum(["streamable-http", "http"]).default("streamable-http"),
    url: z.string().trim().min(1, "url must not be empty"),
    description: z.string().trim().max(500).default(""),
    headers: z.record(z.string(), z.string()).default({}),
    enabled: z.boolean().default(true),
    timeout_ms: z.number().int().min(500).max(300_000).optional(),
  })
  .strict();

const mcpConfigFileSchema = z
  .object({
    mcpServers: z.record(z.string(), z.unknown()).default({}),
  })
  .strict();

const envRefPattern =
  /\$\$|\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g;

/**
 * Resolves the `<NED_HOME>/mcp_config.json` path.
 */
export function resolveMcpConfigPath(homeDir: string): string {
  const base = homeDir.replace(/\/+$/, "");
  return `${base}/mcp_config.json`;
}

/**
 * Expands `$VAR`, `${VAR}`, and `$$` (literal `$`) against `env`.
 * Throws if a referenced environment variable is unset or empty.
 */
export function expandMcpEnvString(
  raw: string,
  serverId: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  return raw.replace(envRefPattern, (match, braced?: string, bare?: string) => {
    if (match === "$$") return "$";
    const varName = braced ?? bare;
    if (!varName) return match;
    const resolved = env[varName];
    if (resolved === undefined || resolved === "") {
      throw new Error(
        `Missing environment variable "${varName}" referenced by MCP server "${serverId}"`,
      );
    }
    return resolved;
  });
}

/**
 * Resolves a server's runtime URL and headers by expanding `$VAR` references.
 */
export function resolveMcpServerRuntimeConfig(
  server: McpServerConfig,
  env: Readonly<Record<string, string | undefined>> = process.env,
): McpServerRuntimeConfig {
  const url = expandMcpEnvString(server.url, server.id, env).trim();
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(url);
  } catch {
    throw new Error(
      `Invalid URL for MCP server "${server.id}" after environment expansion`,
    );
  }

  if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
    throw new Error(
      `MCP server "${server.id}" must use http:// or https:// (got "${parsedUrl.protocol}")`,
    );
  }

  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(server.headers)) {
    headers[key] = expandMcpEnvString(value, server.id, env);
  }

  return {
    id: server.id,
    type: server.type,
    url: parsedUrl.toString(),
    headers,
    timeoutMs: server.timeoutMs,
  };
}

/**
 * Loads and validates `<NED_HOME>/mcp_config.json` without resolving secrets.
 */
export class McpConfigStore {
  readonly configPath: string;

  constructor(homeDir: string) {
    this.configPath = resolveMcpConfigPath(homeDir);
  }

  async load(): Promise<readonly McpServerConfig[]> {
    let raw: string;
    try {
      raw = await readFile(this.configPath, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        return [];
      }
      throw new Error(
        `Failed to read ${this.configPath}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(raw);
    } catch (err) {
      throw new Error(
        `Invalid JSON in ${this.configPath}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    const root = mcpConfigFileSchema.safeParse(parsedJson);
    if (!root.success) {
      const issues = root.error.issues
        .map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
        .join("; ");
      throw new Error(
        `Invalid mcp_config.json at ${this.configPath}: ${issues}`,
      );
    }

    const servers: McpServerConfig[] = [];
    for (const [rawId, rawEntry] of Object.entries(root.data.mcpServers)) {
      const id = rawId.trim();
      if (!id) {
        throw new Error(
          `Invalid mcp_config.json at ${this.configPath}: mcpServers key must not be empty`,
        );
      }

      if (
        rawEntry &&
        typeof rawEntry === "object" &&
        ("command" in rawEntry || "args" in rawEntry)
      ) {
        throw new Error(
          `Invalid MCP server "${id}" in ${this.configPath}: Ned supports only Streamable HTTP MCP servers (stdio command/args are not supported)`,
        );
      }

      const entry = mcpServerEntrySchema.safeParse(rawEntry);
      if (!entry.success) {
        const issues = entry.error.issues
          .map((i) => `${i.path.join(".") || "(entry)"}: ${i.message}`)
          .join("; ");
        throw new Error(
          `Invalid MCP server "${id}" in ${this.configPath}: ${issues}`,
        );
      }

      servers.push({
        id,
        type: entry.data.type,
        url: entry.data.url,
        description: entry.data.description,
        headers: entry.data.headers,
        enabled: entry.data.enabled,
        timeoutMs: entry.data.timeout_ms,
      });
    }

    servers.sort((a, b) => a.id.localeCompare(b.id));
    return servers;
  }

  async listSummaries(): Promise<readonly McpServerSummary[]> {
    const servers = await this.load();
    return servers.map((server) => ({
      id: server.id,
      type: server.type,
      description: server.description,
      enabled: server.enabled,
      hasHeaders: Object.keys(server.headers).length > 0,
    }));
  }
}

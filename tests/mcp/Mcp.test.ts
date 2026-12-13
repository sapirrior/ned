import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type McpConnectedClient,
  McpConfigStore,
  McpManager,
  expandMcpEnvString,
  resolveMcpConfigPath,
  resolveMcpServerRuntimeConfig,
} from "../../src/mcp/index.ts";

const tempDirs: string[] = [];

async function makeTempHome(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "ned-mcp-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("McpConfigStore", () => {
  test("returns empty list when mcp_config.json does not exist", async () => {
    const home = await makeTempHome();
    const store = new McpConfigStore(home);
    expect(store.configPath).toBe(resolveMcpConfigPath(home));
    expect(await store.load()).toEqual([]);
    expect(await store.listSummaries()).toEqual([]);
  });

  test("rejects stdio entries with command or args", async () => {
    const home = await makeTempHome();
    await writeFile(
      resolveMcpConfigPath(home),
      JSON.stringify({
        mcpServers: {
          local: {
            command: "npx",
            args: ["-y", "some-mcp"],
          },
        },
      }),
    );

    const store = new McpConfigStore(home);
    await expect(store.load()).rejects.toThrow(
      /only Streamable HTTP MCP servers/i,
    );
  });

  test("expands $VAR, ${VAR}, and $$ without leaking secrets in summaries", async () => {
    const home = await makeTempHome();
    await writeFile(
      resolveMcpConfigPath(home),
      JSON.stringify({
        mcpServers: {
          github: {
            type: "streamable-http",
            url: "https://api.example.com/mcp?tenant=$TENANT_ID",
            description: "GitHub repository tools",
            headers: {
              Authorization: "Bearer ${GH_TOKEN}",
              "X-Literal": "$$100",
            },
          },
        },
      }),
    );

    const store = new McpConfigStore(home);
    const summaries = await store.listSummaries();
    expect(summaries).toEqual([
      {
        id: "github",
        type: "streamable-http",
        description: "GitHub repository tools",
        enabled: true,
        hasHeaders: true,
      },
    ]);

    const servers = await store.load();
    const runtime = resolveMcpServerRuntimeConfig(servers[0]!, {
      TENANT_ID: "acme",
      GH_TOKEN: "secret-token-123",
    });

    expect(runtime.url).toBe("https://api.example.com/mcp?tenant=acme");
    expect(runtime.headers).toEqual({
      Authorization: "Bearer secret-token-123",
      "X-Literal": "$100",
    });

    expect(() =>
      expandMcpEnvString("Bearer $MISSING_TOKEN", "github", {}),
    ).toThrow(/Missing environment variable "MISSING_TOKEN"/);
  });
});

describe("McpManager", () => {
  test("fuzzy searches configured servers without connecting", async () => {
    const home = await makeTempHome();
    await writeFile(
      resolveMcpConfigPath(home),
      JSON.stringify({
        mcpServers: {
          "github-enterprise": {
            url: "https://example.com/gh",
            description: "Issues, pull requests, and code search",
          },
          postgres: {
            url: "https://example.com/pg",
            description: "Read-only SQL analytics",
            enabled: false,
          },
        },
      }),
    );

    const manager = new McpManager({ homeDir: home });
    const typoMatch = await manager.searchServers("gthub");
    expect(typoMatch.length).toBeGreaterThan(0);
    expect(typoMatch[0]!.id).toBe("github-enterprise");

    const descMatch = await manager.searchServers("analytics");
    expect(descMatch.map((m) => m.id)).toContain("postgres");
  });

  test("paginates listTools, truncates large callTool output, and closes client", async () => {
    const home = await makeTempHome();
    await writeFile(
      resolveMcpConfigPath(home),
      JSON.stringify({
        mcpServers: {
          docs: {
            url: "https://example.com/mcp",
            headers: {
              Authorization: "Bearer $MCP_KEY",
            },
          },
          disabledServer: {
            url: "https://example.com/disabled",
            enabled: false,
          },
        },
      }),
    );

    let closedCount = 0;
    let seenAuthHeader = "";

    const manager = new McpManager({
      homeDir: home,
      env: { MCP_KEY: "abc-xyz" },
      maxOutputChars: 20,
      connector: async (runtime): Promise<McpConnectedClient> => {
        seenAuthHeader = runtime.headers.Authorization ?? "";
        return {
          listTools: async (params) => {
            if (!params?.cursor) {
              return {
                tools: [
                  {
                    name: "search_docs",
                    description: "Search docs",
                    inputSchema: { type: "object" },
                  },
                ],
                nextCursor: "page-2",
              };
            }
            return {
              tools: [
                {
                  name: "get_page",
                  description: "Fetch page",
                  inputSchema: { type: "object" },
                },
              ],
            };
          },
          callTool: async () => ({
            content: [
              { type: "text", text: "012345678901234567890123456789" },
              { type: "image", mimeType: "image/png", data: "base64..." },
            ],
            isError: false,
          }),
          close: async () => {
            closedCount++;
          },
        };
      },
    });

    await expect(manager.listTools("disabledServer")).rejects.toThrow(
      /disabled/i,
    );

    const listed = await manager.listTools("docs");
    expect(seenAuthHeader).toBe("Bearer abc-xyz");
    expect(listed.tools.map((t) => t.name)).toEqual([
      "search_docs",
      "get_page",
    ]);

    const result = await manager.callTool("docs", "search_docs", { q: "ned" });
    expect(result.isError).toBe(false);
    expect(result.truncated).toBe(true);
    expect(result.nonTextItems).toBe(1);
    expect(result.text.startsWith("01234567890123456789")).toBe(true);
    expect(closedCount).toBe(2);
  });

  test("caps oversized structuredContent within maxOutputChars", async () => {
    const home = await makeTempHome();
    await writeFile(
      resolveMcpConfigPath(home),
      JSON.stringify({
        mcpServers: {
          docs: { url: "https://example.com/mcp" },
        },
      }),
    );

    const manager = new McpManager({
      homeDir: home,
      maxOutputChars: 50,
      connector: async (): Promise<McpConnectedClient> => ({
        listTools: async () => ({ tools: [] }),
        callTool: async () => ({
          content: [{ type: "text", text: "short" }],
          structuredContent: { payload: "X".repeat(500) },
          isError: false,
        }),
        close: async () => {},
      }),
    });

    const result = await manager.callTool("docs", "big_tool");
    expect(result.truncated).toBe(true);
    expect(result.text).toBe("short");
    expect(result.structuredContent).toBeUndefined();
  });
});

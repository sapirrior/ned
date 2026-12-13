import { describe, expect, test } from "bun:test";
import type { ToolExecutionContext } from "@amaranthic/hernex";
import { createWebSearchTool } from "../../src/tools/index.ts";
import {
  createWebSearchAccess,
  type WebSearchFetch,
} from "../../src/utils/index.ts";

const dummyContext: ToolExecutionContext = {
  toolCallId: "call-ws-1",
  threadId: "main",
  workingDirectory: "/tmp",
};

describe("WebSearchAccess & WebSearchTool", () => {
  test("prioritizes configured keyed provider (Brave) and maps offset, time, and domain filters", async () => {
    const requestedUrls: string[] = [];
    const fetchFn: WebSearchFetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      requestedUrls.push(url);
      expect(
        (init?.headers as Record<string, string>)["X-Subscription-Token"],
      ).toBe("brave-secret-123");
      return new Response(
        JSON.stringify({
          web: {
            results: [
              {
                title: "<b>Bun</b> Docs",
                url: "https://bun.sh/docs",
                description: "Fast &amp; modern runtime",
              },
              {
                title: "Blocked Site",
                url: "https://spam.example.com/post",
                description: "Should be filtered out",
              },
              {
                title: "GitHub Repo",
                url: "https://github.com/oven-sh/bun",
                description: "Source code",
              },
            ],
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };

    const access = createWebSearchAccess({
      fetchFn,
      env: { BRAVE_SEARCH_API_KEY: "brave-secret-123" },
    });

    const out = await access.search({
      query: "bun runtime",
      limit: 2,
      offset: 2,
      time: "week",
      allowedDomains: ["bun.sh", "github.com"],
      blockedDomains: ["spam.example.com"],
    });

    expect(out.provider).toBe("brave");
    expect(requestedUrls).toHaveLength(1);
    const parsedUrl = new URL(requestedUrls[0]!);
    expect(parsedUrl.searchParams.get("offset")).toBe("1");
    expect(parsedUrl.searchParams.get("freshness")).toBe("pw");
    expect(out.results).toEqual([
      {
        title: "Bun Docs",
        url: "https://bun.sh/docs",
        snippet: "Fast & modern runtime",
      },
      {
        title: "GitHub Repo",
        url: "https://github.com/oven-sh/bun",
        snippet: "Source code",
      },
    ]);
    expect(out.hasNextPage).toBe(true);
    expect(out.nextOffset).toBe(4);
    expect(out.cached).toBe(false);

    // Repeat query hits 15-minute cache without calling fetch again.
    const cachedOut = await access.search({
      query: "BUN RUNTIME",
      limit: 2,
      offset: 2,
      time: "week",
      allowedDomains: ["github.com", "bun.sh"],
      blockedDomains: ["spam.example.com"],
    });
    expect(cachedOut.cached).toBe(true);
    expect(requestedUrls).toHaveLength(1);
  });

  test("cools down rate-limited or MCP-errored providers and fails over to SSE Exa response", async () => {
    const calledHosts: string[] = [];
    const fetchFn: WebSearchFetch = async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      const host = new URL(url).hostname;
      calledHosts.push(host);

      if (host === "api.tavily.com") {
        return new Response("Too Many Requests", {
          status: 429,
          headers: { "Retry-After": "120" },
        });
      }
      if (host === "mcp.firecrawl.dev") {
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            result: {
              isError: true,
              content: [{ type: "text", text: "Keyless quota exhausted" }],
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (host === "mcp.exa.ai") {
        const sse = [
          "event: message",
          `data: ${JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            result: {
              content: [
                {
                  type: "text",
                  text: [
                    "Title: Exa Result 1",
                    "URL: https://example.org/a",
                    "Published: 2026-12-01T00:00:00Z",
                    "Highlights:",
                    "First snippet",
                    "",
                    "---",
                    "",
                    "Title: Exa Result 2",
                    "URL: https://example.org/b",
                    "Published: N/A",
                    "Text:",
                    "Second snippet",
                  ].join("\n"),
                },
              ],
            },
          })}`,
          "",
        ].join("\n");
        return new Response(sse, {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        });
      }
      return new Response("Unavailable", { status: 503 });
    };

    let now = 1_000_000;
    const access = createWebSearchAccess({
      fetchFn,
      env: {},
      nowFn: () => now,
      randomFn: () => 0.35,
    });

    const first = await access.search({
      query: "ned agent",
      limit: 1,
      offset: 1,
    });
    expect(first.provider).toBe("exa");
    expect(first.results).toEqual([
      {
        title: "Exa Result 2",
        url: "https://example.org/b",
        snippet: "Second snippet",
      },
    ]);
    expect(first.hasNextPage).toBe(false);

    // Subsequent search skips cooled-down providers.
    calledHosts.length = 0;
    now += 10_000;
    const second = await access.search({ query: "another query" });
    expect(second.provider).toBe("exa");
    expect(calledHosts).not.toContain("api.tavily.com");
    expect(calledHosts).not.toContain("mcp.firecrawl.dev");
  });

  test("surfaces 401/403 auth errors on keyed provider without leaking API key", async () => {
    const secretKey = "sk-serper-super-secret-xyz";
    const access = createWebSearchAccess({
      fetchFn: async () =>
        new Response(`Invalid key ${secretKey}`, { status: 401 }),
      env: { SERPER_API_KEY: secretKey },
    });

    const tool = createWebSearchTool({ access });
    const output = await tool.execute({ query: "test auth" }, dummyContext);

    expect(output.results).toEqual([]);
    expect(output.content).toContain("Web Search Error");
    expect(output.content).toContain("serper returned HTTP 401");
    expect(output.content).not.toContain(secretKey);
  });

  test("supports SearXNG self-hosted search via NED_SEARXNG_URL", async () => {
    const requestedUrls: string[] = [];
    const access = createWebSearchAccess({
      fetchFn: async (input) => {
        requestedUrls.push(String(input));
        return new Response(
          JSON.stringify({
            results: [
              {
                title: "SearXNG Hit",
                url: "https://docs.example.com/guide",
                content: "Self-hosted result",
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      },
      env: { NED_SEARXNG_URL: "https://search.internal.local/" },
    });

    const tool = createWebSearchTool({ access });
    const output = await tool.execute(
      { query: "self hosted", limit: 5, offset: 5, time: "day" },
      dummyContext,
    );

    expect(requestedUrls).toEqual([
      "https://search.internal.local/search?q=self+hosted&format=json&pageno=2&time_range=day",
    ]);
    expect(output.provider).toBe("searxng");
    expect(output.content).toContain(
      "**[SearXNG Hit](https://docs.example.com/guide)**",
    );
  });

  test("evicts expired search cache entries and enforces maxEntries and maxBytes LRU limits", async () => {
    let nowMs = 1_000;
    const access = createWebSearchAccess({
      cacheTtlMs: 1_000,
      cacheMaxEntries: 2,
      cacheMaxBytes: 1_200,
      nowFn: () => nowMs,
      fetchFn: async () =>
        new Response(
          JSON.stringify({
            results: [
              {
                title: "Result",
                url: "https://example.com/item",
                content: "Snippet",
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      env: { NED_SEARXNG_URL: "https://search.internal.local/" },
    });

    await access.search({ query: "alpha" });
    await access.search({ query: "beta" });
    expect(access.getCacheStats().entries).toBe(2);

    // Touch "alpha" so "beta" becomes least-recently used
    const alphaHit = await access.search({ query: "alpha" });
    expect(alphaHit.cached).toBe(true);

    // Inserting "gamma" evicts LRU ("beta") rather than "alpha"
    await access.search({ query: "gamma" });
    expect(access.getCacheStats().entries).toBe(2);
    expect((await access.search({ query: "alpha" })).cached).toBe(true);
    expect((await access.search({ query: "beta" })).cached).toBe(false);

    // Advance past TTL: expired entries are evicted on next lookup/insert
    nowMs += 2_000;
    const afterTtl = await access.search({ query: "delta" });
    expect(afterTtl.cached).toBe(false);
    expect(access.getCacheStats().entries).toBe(1);
    expect(access.getCacheStats().bytes).toBeLessThanOrEqual(1_200);
  });
});

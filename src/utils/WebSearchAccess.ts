import { logger, redactSecrets } from "./Logger.ts";

export type WebSearchProviderId =
  | "searxng"
  | "brave"
  | "serper"
  | "tavily"
  | "exa"
  | "firecrawl"
  | "parallel"
  | "tinyfish";

export type WebSearchTimeFilter = "all" | "day" | "week" | "month" | "year";

export interface WebSearchResultItem {
  readonly title: string;
  readonly url: string;
  readonly snippet: string;
  readonly publishedAt?: string;
}

export interface WebSearchQueryInput {
  readonly query: string;
  readonly limit?: number;
  readonly offset?: number;
  readonly time?: WebSearchTimeFilter;
  readonly allowedDomains?: readonly string[];
  readonly blockedDomains?: readonly string[];
}

export interface WebSearchQueryOutput {
  readonly query: string;
  readonly provider: WebSearchProviderId;
  readonly results: readonly WebSearchResultItem[];
  readonly totalResults: number;
  readonly offset: number;
  readonly nextOffset?: number;
  readonly hasNextPage: boolean;
  readonly cached: boolean;
  readonly durationMs: number;
}

export type WebSearchFetch = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

export interface WebSearchAccessOptions {
  readonly fetchFn?: WebSearchFetch;
  readonly env?: Record<string, string | undefined>;
  readonly cacheTtlMs?: number;
  readonly cacheMaxEntries?: number;
  readonly cacheMaxBytes?: number;
  readonly requestTimeoutMs?: number;
  readonly maxResponseBytes?: number;
  readonly nowFn?: () => number;
  readonly randomFn?: () => number;
}

const defaultCacheTtlMs = 15 * 60 * 1000;
const defaultCacheMaxEntries = 256;
const defaultCacheMaxBytes = 4 * 1024 * 1024;
const defaultRequestTimeoutMs = 25_000;
const defaultMaxResponseBytes = 256 * 1024;
const defaultLimit = 10;
const maxLimit = 25;
const quotaCooldownMs = 15 * 60 * 1000;
const transientCooldownMs = 60 * 1000;

const keylessProviderIds: readonly WebSearchProviderId[] = [
  "exa",
  "tavily",
  "firecrawl",
  "parallel",
  "tinyfish",
];

const validProviderIds = new Set<WebSearchProviderId>([
  "searxng",
  "brave",
  "serper",
  "tavily",
  "exa",
  "firecrawl",
  "parallel",
  "tinyfish",
]);

class WebSearchProviderError extends Error {
  readonly status?: number;
  readonly cooldownMs?: number;
  readonly isAuthError: boolean;

  constructor(
    message: string,
    options: {
      readonly status?: number;
      readonly cooldownMs?: number;
      readonly isAuthError?: boolean;
    } = {},
  ) {
    super(message);
    this.name = "WebSearchProviderError";
    this.status = options.status;
    this.cooldownMs = options.cooldownMs;
    this.isAuthError = options.isAuthError ?? false;
  }
}

interface NormalizedProviderContext {
  readonly query: string;
  readonly limit: number;
  readonly offset: number;
  readonly time?: Exclude<WebSearchTimeFilter, "all">;
  readonly allowedDomains: readonly string[];
  readonly blockedDomains: readonly string[];
  readonly signal: AbortSignal;
}

interface CachedSearchEntry {
  readonly timestamp: number;
  readonly sizeBytes: number;
  readonly output: Omit<WebSearchQueryOutput, "cached" | "durationMs">;
}

function normalizeDomainEntry(raw: string): string | null {
  const trimmed = raw.trim().replace(/^-/, "").toLowerCase();
  if (!trimmed) return null;
  try {
    const parsed = trimmed.includes("://")
      ? new URL(trimmed)
      : new URL(`https://${trimmed}`);
    const host = parsed.hostname.replace(/^www\./, "").replace(/\.+$/, "");
    return host || null;
  } catch {
    return null;
  }
}

function normalizeDomainList(domains?: readonly string[]): string[] {
  const out: string[] = [];
  for (const raw of domains ?? []) {
    const domain = normalizeDomainEntry(raw);
    if (domain && !out.includes(domain)) {
      out.push(domain);
    }
  }
  return out;
}

function hostMatchesDomain(hostname: string, domain: string): boolean {
  return hostname === domain || hostname.endsWith(`.${domain}`);
}

function matchesDomainFilters(
  url: string,
  allowedDomains: readonly string[],
  blockedDomains: readonly string[],
): boolean {
  if (allowedDomains.length === 0 && blockedDomains.length === 0) return true;
  let hostname: string;
  try {
    hostname = new URL(url).hostname.toLowerCase();
  } catch {
    return false;
  }
  if (
    allowedDomains.length > 0 &&
    !allowedDomains.some((domain) => hostMatchesDomain(hostname, domain))
  ) {
    return false;
  }
  return !blockedDomains.some((domain) => hostMatchesDomain(hostname, domain));
}

function buildQueryWithDomains(
  query: string,
  allowedDomains: readonly string[],
  blockedDomains: readonly string[],
): string {
  const parts = [query];
  if (allowedDomains.length === 1) {
    parts.push(`site:${allowedDomains[0]}`);
  } else if (allowedDomains.length > 1) {
    parts.push(
      `(${allowedDomains.map((domain) => `site:${domain}`).join(" OR ")})`,
    );
  }
  for (const domain of blockedDomains) {
    parts.push(`-site:${domain}`);
  }
  return parts.join(" ");
}

function normalizeHttpUrl(raw: string | undefined): string | null {
  if (!raw?.trim()) return null;
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    if (parsed.username || parsed.password) return null;
    parsed.search = "";
    parsed.hash = "";
    return parsed.toString().replace(/\/+$/, "");
  } catch {
    return null;
  }
}

function stripHtmlTags(value: string): string {
  return value
    .replace(/<[^>]*>/g, "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&nbsp;/g, " ")
    .trim();
}

function parseRetryAfterMs(headerValue: string | null, nowMs: number): number {
  if (!headerValue?.trim()) return transientCooldownMs;
  const seconds = Number(headerValue);
  if (Number.isFinite(seconds)) {
    return seconds >= 0 ? seconds * 1000 : transientCooldownMs;
  }
  const dateMs = Date.parse(headerValue);
  return Number.isFinite(dateMs)
    ? Math.max(0, dateMs - nowMs)
    : transientCooldownMs;
}

function cooldownForStatus(
  status: number,
  retryAfterHeader: string | null,
  nowMs: number,
): number {
  if (status === 429) return parseRetryAfterMs(retryAfterHeader, nowMs);
  if (status === 402 || status === 432) return quotaCooldownMs;
  return transientCooldownMs;
}

function toIsoDateIfValid(raw: unknown): string | undefined {
  if (typeof raw !== "string" || !raw.trim() || raw.trim() === "N/A") {
    return undefined;
  }
  const ms = Date.parse(raw.trim());
  return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
}

function timeFilterStartIso(
  time: Exclude<WebSearchTimeFilter, "all">,
  nowMs: number,
): string {
  const daysByFilter: Record<Exclude<WebSearchTimeFilter, "all">, number> = {
    day: 1,
    week: 7,
    month: 30,
    year: 365,
  };
  return new Date(nowMs - daysByFilter[time] * 86_400_000).toISOString();
}

async function readBoundedText(
  response: Response,
  maxBytes: number,
): Promise<string> {
  if (!response.body) {
    return await response.text();
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new WebSearchProviderError(
          `Search response exceeded ${maxBytes} bytes`,
          { cooldownMs: transientCooldownMs },
        );
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(merged);
}

function extractMcpJsonRpcResult(
  body: string,
): { readonly result: unknown } | { readonly error: string } | undefined {
  const parsePayload = (payload: string) => {
    const trimmed = payload.trim();
    if (!trimmed.startsWith("{")) return undefined;
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      if (!parsed || typeof parsed !== "object") return undefined;
      if (!("id" in parsed) || "method" in parsed) return undefined;
      if (parsed.error && typeof parsed.error === "object") {
        const errObj = parsed.error as Record<string, unknown>;
        return {
          error:
            typeof errObj.message === "string"
              ? errObj.message
              : "MCP search request failed",
        };
      }
      if (!("result" in parsed)) return undefined;
      return { result: parsed.result };
    } catch {
      return undefined;
    }
  };

  const direct = parsePayload(body);
  if (direct) return direct;

  for (const line of body.split("\n")) {
    if (!line.startsWith("data: ")) continue;
    const extracted = parsePayload(line.slice(6));
    if (extracted) return extracted;
  }
  return undefined;
}

export class WebSearchAccess {
  private readonly fetchFn: WebSearchFetch;
  private readonly env: Record<string, string | undefined>;
  private readonly cacheTtlMs: number;
  private readonly cacheMaxEntries: number;
  private readonly cacheMaxBytes: number;
  private readonly requestTimeoutMs: number;
  private readonly maxResponseBytes: number;
  private readonly nowFn: () => number;
  private readonly randomFn: () => number;
  private readonly cooldowns = new Map<WebSearchProviderId, number>();
  private readonly cache = new Map<string, CachedSearchEntry>();
  private cacheBytes = 0;

  constructor(options: WebSearchAccessOptions = {}) {
    this.fetchFn = options.fetchFn ?? fetch;
    this.env = options.env ?? process.env;
    this.cacheTtlMs = options.cacheTtlMs ?? defaultCacheTtlMs;
    this.cacheMaxEntries = options.cacheMaxEntries ?? defaultCacheMaxEntries;
    this.cacheMaxBytes = options.cacheMaxBytes ?? defaultCacheMaxBytes;
    this.requestTimeoutMs = options.requestTimeoutMs ?? defaultRequestTimeoutMs;
    this.maxResponseBytes = options.maxResponseBytes ?? defaultMaxResponseBytes;
    this.nowFn = options.nowFn ?? (() => Date.now());
    this.randomFn = options.randomFn ?? (() => Math.random());
  }

  private getEnv(name: string): string | undefined {
    const val = this.env[name]?.trim();
    return val ? val : undefined;
  }

  private getCredential(provider: WebSearchProviderId): string | undefined {
    switch (provider) {
      case "searxng":
        return normalizeHttpUrl(this.getEnv("NED_SEARXNG_URL")) ?? undefined;
      case "brave":
        return (
          this.getEnv("BRAVE_SEARCH_API_KEY") ?? this.getEnv("BRAVE_API_KEY")
        );
      case "serper":
        return this.getEnv("SERPER_API_KEY");
      case "tavily":
        return this.getEnv("TAVILY_API_KEY");
      case "exa":
        return this.getEnv("EXA_API_KEY");
      case "firecrawl":
        return this.getEnv("FIRECRAWL_API_KEY");
      case "parallel":
        return this.getEnv("PARALLEL_API_KEY");
      case "tinyfish":
        return this.getEnv("TINYFISH_API_KEY");
    }
  }

  private isKeyOnlyProvider(provider: WebSearchProviderId): boolean {
    return (
      provider === "searxng" || provider === "brave" || provider === "serper"
    );
  }

  private getPinnedProvider(): WebSearchProviderId | undefined {
    const raw = this.getEnv("NED_WEBSEARCH_PROVIDER")?.toLowerCase();
    if (!raw || raw === "auto") return undefined;
    if (validProviderIds.has(raw as WebSearchProviderId)) {
      return raw as WebSearchProviderId;
    }
    logger.warn(
      `Ignoring invalid NED_WEBSEARCH_PROVIDER="${raw}". Falling back to auto routing.`,
      { subsystem: "tool" },
    );
    return undefined;
  }

  private pruneExpiredCooldowns(nowMs: number): void {
    for (const [id, until] of this.cooldowns) {
      if (until <= nowMs) {
        this.cooldowns.delete(id);
      }
    }
  }

  private buildCandidateOrder(nowMs: number): WebSearchProviderId[] {
    const pinned = this.getPinnedProvider();
    if (pinned) {
      if (this.isKeyOnlyProvider(pinned) && !this.getCredential(pinned)) {
        throw new WebSearchProviderError(
          `Pinned webSearch provider "${pinned}" is missing its required environment configuration.`,
          { isAuthError: true },
        );
      }
      return [pinned];
    }

    this.pruneExpiredCooldowns(nowMs);

    const configuredKeyed: WebSearchProviderId[] = [];
    const configuredOrder: WebSearchProviderId[] = [
      "searxng",
      "brave",
      "serper",
      "tavily",
      "exa",
      "firecrawl",
      "parallel",
      "tinyfish",
    ];
    for (const id of configuredOrder) {
      if (this.getCredential(id) && !this.cooldowns.has(id)) {
        configuredKeyed.push(id);
      }
    }

    const availableKeyless = keylessProviderIds.filter(
      (id) => !configuredKeyed.includes(id) && !this.cooldowns.has(id),
    );
    // Shuffle keyless pool so requests distribute across providers.
    const shuffledKeyless = [...availableKeyless];
    for (let i = shuffledKeyless.length - 1; i > 0; i--) {
      const j = Math.floor(this.randomFn() * (i + 1));
      const tmp = shuffledKeyless[i]!;
      shuffledKeyless[i] = shuffledKeyless[j]!;
      shuffledKeyless[j] = tmp;
    }

    const combined = [...configuredKeyed, ...shuffledKeyless];
    if (combined.length > 0) {
      return combined;
    }

    // If all providers are on cooldown, try keyless pool anyway as last resort.
    return [...keylessProviderIds];
  }

  getCacheStats(): { readonly entries: number; readonly bytes: number } {
    return {
      entries: this.cache.size,
      bytes: this.cacheBytes,
    };
  }

  private deleteCacheEntry(key: string): void {
    const existing = this.cache.get(key);
    if (!existing) return;
    this.cache.delete(key);
    this.cacheBytes = Math.max(0, this.cacheBytes - existing.sizeBytes);
  }

  private pruneExpiredCache(nowMs: number): void {
    for (const [key, entry] of this.cache) {
      if (nowMs - entry.timestamp >= this.cacheTtlMs) {
        this.deleteCacheEntry(key);
      }
    }
  }

  private setCacheEntry(
    key: string,
    output: Omit<WebSearchQueryOutput, "cached" | "durationMs">,
    nowMs: number,
  ): void {
    this.pruneExpiredCache(nowMs);
    this.deleteCacheEntry(key);

    if (this.cacheMaxEntries <= 0 || this.cacheMaxBytes <= 0) {
      return;
    }

    const sizeBytes =
      Buffer.byteLength(key, "utf8") +
      Buffer.byteLength(JSON.stringify(output), "utf8");
    if (sizeBytes > this.cacheMaxBytes) {
      return;
    }

    while (
      this.cache.size >= this.cacheMaxEntries ||
      this.cacheBytes + sizeBytes > this.cacheMaxBytes
    ) {
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey === undefined) break;
      this.deleteCacheEntry(oldestKey);
    }

    this.cache.set(key, {
      timestamp: nowMs,
      sizeBytes,
      output,
    });
    this.cacheBytes += sizeBytes;
  }

  private getCacheKey(input: NormalizedProviderContext): string {
    return JSON.stringify({
      q: input.query.toLowerCase(),
      limit: input.limit,
      offset: input.offset,
      time: input.time ?? "all",
      allowed: [...input.allowedDomains].sort(),
      blocked: [...input.blockedDomains].sort(),
      pinned: this.getPinnedProvider() ?? "auto",
    });
  }

  async search(
    input: WebSearchQueryInput,
    abortSignal?: AbortSignal,
  ): Promise<WebSearchQueryOutput> {
    const startMs = this.nowFn();
    const query = input.query.trim();
    if (!query) {
      throw new Error("Search query cannot be empty.");
    }

    const limit = Math.max(
      1,
      Math.min(maxLimit, Math.floor(input.limit ?? defaultLimit)),
    );
    const offset = Math.max(0, Math.floor(input.offset ?? 0));
    const time = input.time && input.time !== "all" ? input.time : undefined;
    const allowedDomains = normalizeDomainList(input.allowedDomains);
    const blockedDomains = normalizeDomainList(input.blockedDomains);

    const timeoutSignal = AbortSignal.timeout(this.requestTimeoutMs);
    const signal = abortSignal
      ? AbortSignal.any([timeoutSignal, abortSignal])
      : timeoutSignal;

    const ctx: NormalizedProviderContext = {
      query,
      limit,
      offset,
      time,
      allowedDomains,
      blockedDomains,
      signal,
    };

    const cacheKey = this.getCacheKey(ctx);
    const cached = this.cache.get(cacheKey);
    if (cached) {
      if (startMs - cached.timestamp < this.cacheTtlMs) {
        // Refresh LRU recency without resetting the entry's TTL timestamp
        this.cache.delete(cacheKey);
        this.cache.set(cacheKey, cached);
        return {
          ...cached.output,
          cached: true,
          durationMs: Math.max(0, this.nowFn() - startMs),
        };
      }
      this.deleteCacheEntry(cacheKey);
    }

    const candidates = this.buildCandidateOrder(startMs);
    let lastError: Error | undefined;

    for (const provider of candidates) {
      if (abortSignal?.aborted) {
        throw new Error("Web search aborted.");
      }
      try {
        const rawResults = await this.executeProvider(provider, ctx);
        const filtered = rawResults.filter((item) =>
          matchesDomainFilters(
            item.url,
            ctx.allowedDomains,
            ctx.blockedDomains,
          ),
        );

        const providerHandlesOffset =
          provider === "searxng" ||
          provider === "brave" ||
          provider === "serper";
        const pageItems = providerHandlesOffset
          ? filtered.slice(0, ctx.limit)
          : filtered.slice(ctx.offset, ctx.offset + ctx.limit);
        const hasNextPage = providerHandlesOffset
          ? filtered.length > ctx.limit || pageItems.length === ctx.limit
          : filtered.length > ctx.offset + ctx.limit;
        const nextOffset =
          hasNextPage && pageItems.length > 0
            ? ctx.offset + pageItems.length
            : undefined;

        const outputBase: Omit<WebSearchQueryOutput, "cached" | "durationMs"> =
          {
            query: ctx.query,
            provider,
            results: pageItems,
            totalResults: pageItems.length,
            offset: ctx.offset,
            ...(nextOffset !== undefined ? { nextOffset } : {}),
            hasNextPage,
          };

        this.setCacheEntry(cacheKey, outputBase, this.nowFn());

        return {
          ...outputBase,
          cached: false,
          durationMs: Math.max(0, this.nowFn() - startMs),
        };
      } catch (err) {
        const errorObj =
          err instanceof Error ? err : new Error(String(err ?? "Unknown"));
        lastError = errorObj;

        if (
          errorObj instanceof WebSearchProviderError &&
          errorObj.isAuthError
        ) {
          throw errorObj;
        }

        const nowMs = this.nowFn();
        const cooldownMs =
          errorObj instanceof WebSearchProviderError && errorObj.cooldownMs
            ? errorObj.cooldownMs
            : transientCooldownMs;
        this.cooldowns.set(provider, nowMs + cooldownMs);

        logger.warn(
          `WebSearch provider "${provider}" failed (${redactSecrets(errorObj.message)}); failing over`,
          { subsystem: "tool" },
        );
      }
    }

    throw (
      lastError ??
      new Error(
        "All configured web search providers failed or are unavailable.",
      )
    );
  }

  private async fetchChecked(
    url: string,
    init: RequestInit,
    provider: WebSearchProviderId,
    hasExplicitKey: boolean,
  ): Promise<string> {
    let response: Response;
    try {
      response = await this.fetchFn(url, init);
    } catch (err) {
      throw new WebSearchProviderError(
        `${provider} request failed: ${err instanceof Error ? err.message : String(err)}`,
        { cooldownMs: transientCooldownMs },
      );
    }

    if (!response.ok) {
      const nowMs = this.nowFn();
      const bodySnippet = (await response.text().catch(() => "")).slice(0, 300);
      const isAuthError =
        hasExplicitKey && (response.status === 401 || response.status === 403);
      throw new WebSearchProviderError(
        `${provider} returned HTTP ${response.status}${bodySnippet ? `: ${redactSecrets(bodySnippet)}` : ""}`,
        {
          status: response.status,
          cooldownMs: cooldownForStatus(
            response.status,
            response.headers.get("retry-after"),
            nowMs,
          ),
          isAuthError,
        },
      );
    }

    return await readBoundedText(response, this.maxResponseBytes);
  }

  private async callMcpTool(
    endpoint: string,
    toolName: string,
    args: Record<string, unknown>,
    headers: Record<string, string>,
    provider: WebSearchProviderId,
    hasExplicitKey: boolean,
    signal: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const bodyText = await this.fetchChecked(
      endpoint,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          ...headers,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: toolName, arguments: args },
        }),
        signal,
      },
      provider,
      hasExplicitKey,
    );

    const extracted = extractMcpJsonRpcResult(bodyText);
    if (!extracted) {
      throw new WebSearchProviderError(
        `${provider} returned an empty or invalid MCP response`,
        { cooldownMs: transientCooldownMs },
      );
    }
    if ("error" in extracted) {
      throw new WebSearchProviderError(`${provider}: ${extracted.error}`, {
        cooldownMs: quotaCooldownMs,
      });
    }
    const result = extracted.result;
    if (!result || typeof result !== "object") {
      throw new WebSearchProviderError(
        `${provider} returned non-object result`,
        {
          cooldownMs: transientCooldownMs,
        },
      );
    }
    const resultRecord = result as Record<string, unknown>;
    if (resultRecord.isError === true) {
      const content = Array.isArray(resultRecord.content)
        ? resultRecord.content
            .map((item) =>
              item &&
              typeof item === "object" &&
              typeof (item as Record<string, unknown>).text === "string"
                ? ((item as Record<string, unknown>).text as string)
                : "",
            )
            .filter(Boolean)
            .join("\n")
        : "";
      throw new WebSearchProviderError(
        `${provider} reported tool error${content ? `: ${content.slice(0, 300)}` : ""}`,
        { cooldownMs: quotaCooldownMs },
      );
    }
    return resultRecord;
  }

  private async executeProvider(
    provider: WebSearchProviderId,
    ctx: NormalizedProviderContext,
  ): Promise<WebSearchResultItem[]> {
    const key = this.getCredential(provider);
    const hasExplicitKey = Boolean(key);
    const domainQuery = buildQueryWithDomains(
      ctx.query,
      ctx.allowedDomains,
      ctx.blockedDomains,
    );
    const fetchCount = Math.min(maxLimit, ctx.offset + ctx.limit + 1);

    switch (provider) {
      case "searxng": {
        if (!key) {
          throw new WebSearchProviderError(
            "NED_SEARXNG_URL is not configured.",
            {
              isAuthError: true,
            },
          );
        }
        const url = new URL(`${key}/search`);
        url.searchParams.set("q", domainQuery);
        url.searchParams.set("format", "json");
        url.searchParams.set(
          "pageno",
          String(Math.floor(ctx.offset / ctx.limit) + 1),
        );
        if (ctx.time) url.searchParams.set("time_range", ctx.time);
        const body = await this.fetchChecked(
          url.toString(),
          {
            method: "GET",
            headers: { Accept: "application/json" },
            signal: ctx.signal,
          },
          provider,
          true,
        );
        const data = JSON.parse(body) as {
          results?: Array<{ title?: string; url?: string; content?: string }>;
        };
        return (data.results ?? [])
          .filter((r) => typeof r.url === "string" && r.url.trim().length > 0)
          .map((r) => ({
            title: r.title?.trim() || r.url!,
            url: r.url!,
            snippet: r.content?.trim() ?? "",
          }));
      }

      case "brave": {
        if (!key) {
          throw new WebSearchProviderError("BRAVE_SEARCH_API_KEY is missing.", {
            isAuthError: true,
          });
        }
        const params = new URLSearchParams({
          q: domainQuery,
          count: String(Math.min(20, ctx.limit + 1)),
        });
        const pageOffset = Math.min(9, Math.floor(ctx.offset / ctx.limit));
        if (pageOffset > 0) params.set("offset", String(pageOffset));
        if (ctx.time) {
          const freshness: Record<
            Exclude<WebSearchTimeFilter, "all">,
            string
          > = {
            day: "pd",
            week: "pw",
            month: "pm",
            year: "py",
          };
          params.set("freshness", freshness[ctx.time]);
        }
        const body = await this.fetchChecked(
          `https://api.search.brave.com/res/v1/web/search?${params.toString()}`,
          {
            method: "GET",
            headers: {
              "X-Subscription-Token": key,
              Accept: "application/json",
            },
            signal: ctx.signal,
          },
          provider,
          true,
        );
        const data = JSON.parse(body) as {
          web?: {
            results?: Array<{
              title?: string;
              url?: string;
              description?: string;
            }>;
          };
        };
        return (data.web?.results ?? [])
          .filter((r) => typeof r.url === "string" && r.url.trim().length > 0)
          .map((r) => ({
            title: stripHtmlTags(r.title ?? "") || r.url!,
            url: r.url!,
            snippet: stripHtmlTags(r.description ?? ""),
          }));
      }

      case "serper": {
        if (!key) {
          throw new WebSearchProviderError("SERPER_API_KEY is missing.", {
            isAuthError: true,
          });
        }
        const tbsMap: Record<Exclude<WebSearchTimeFilter, "all">, string> = {
          day: "qdr:d",
          week: "qdr:w",
          month: "qdr:m",
          year: "qdr:y",
        };
        const page = Math.floor(ctx.offset / ctx.limit) + 1;
        const body = await this.fetchChecked(
          "https://google.serper.dev/search",
          {
            method: "POST",
            headers: {
              "X-API-KEY": key,
              "Content-Type": "application/json",
              Accept: "application/json",
            },
            body: JSON.stringify({
              q: domainQuery,
              num: Math.min(20, ctx.limit + 1),
              ...(page > 1 ? { page } : {}),
              ...(ctx.time ? { tbs: tbsMap[ctx.time] } : {}),
            }),
            signal: ctx.signal,
          },
          provider,
          true,
        );
        const data = JSON.parse(body) as {
          organic?: Array<{ title?: string; link?: string; snippet?: string }>;
        };
        return (data.organic ?? [])
          .filter((r) => typeof r.link === "string" && r.link.trim().length > 0)
          .map((r) => ({
            title: r.title?.trim() || r.link!,
            url: r.link!,
            snippet: r.snippet?.trim() ?? "",
          }));
      }

      case "tavily": {
        const body = await this.fetchChecked(
          "https://api.tavily.com/search",
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Accept: "application/json",
              "X-Client-Name": "ned",
              ...(key
                ? { Authorization: `Bearer ${key}` }
                : { "X-Tavily-Access-Mode": "keyless" }),
            },
            body: JSON.stringify({
              query: ctx.query,
              search_depth: "basic",
              chunks_per_source: 3,
              max_results: Math.min(20, fetchCount),
              ...(ctx.time ? { time_range: ctx.time } : {}),
              ...(ctx.allowedDomains.length > 0
                ? { include_domains: ctx.allowedDomains }
                : {}),
              ...(ctx.blockedDomains.length > 0
                ? { exclude_domains: ctx.blockedDomains }
                : {}),
            }),
            signal: ctx.signal,
          },
          provider,
          hasExplicitKey,
        );
        const data = JSON.parse(body) as {
          results?: Array<{
            title?: string;
            url?: string;
            content?: string;
            published_date?: string;
          }>;
        };
        return (data.results ?? [])
          .filter((r) => typeof r.url === "string" && r.url.trim().length > 0)
          .map((r) => ({
            title: r.title?.trim() || r.url!,
            url: r.url!,
            snippet: r.content?.trim() ?? "",
            ...(toIsoDateIfValid(r.published_date)
              ? { publishedAt: toIsoDateIfValid(r.published_date) }
              : {}),
          }));
      }

      case "exa": {
        const url = new URL("https://mcp.exa.ai/mcp");
        if (key) url.searchParams.set("exaApiKey", key);
        const exaArgs: Record<string, unknown> = {
          query: domainQuery,
          numResults: fetchCount,
        };
        if (ctx.time) {
          exaArgs.startPublishedDate = timeFilterStartIso(
            ctx.time,
            this.nowFn(),
          );
        }
        const result = await this.callMcpTool(
          url.toString(),
          "web_search_exa",
          exaArgs,
          {},
          provider,
          hasExplicitKey,
          ctx.signal,
        );
        const text = extractFirstTextContent(result);
        return text ? parseExaTextResults(text) : [];
      }

      case "firecrawl": {
        const result = await this.callMcpTool(
          "https://mcp.firecrawl.dev/v2/mcp",
          "firecrawl_search",
          { query: domainQuery, limit: fetchCount },
          key ? { Authorization: `Bearer ${key}` } : {},
          provider,
          hasExplicitKey,
          ctx.signal,
        );
        const text = extractFirstTextContent(result);
        if (!text) return [];
        const parsed = JSON.parse(text) as {
          data?: {
            web?: Array<{
              url?: string;
              title?: string | null;
              description?: string | null;
            }>;
          };
        };
        return (parsed.data?.web ?? [])
          .filter((r) => typeof r.url === "string" && r.url.trim().length > 0)
          .map((r) => ({
            title: r.title?.trim() || r.url!,
            url: r.url!,
            snippet: r.description?.trim() ?? "",
          }));
      }

      case "parallel": {
        const result = await this.callMcpTool(
          "https://search.parallel.ai/mcp",
          "web_search",
          { objective: domainQuery, search_queries: [domainQuery] },
          key ? { Authorization: `Bearer ${key}` } : {},
          provider,
          hasExplicitKey,
          ctx.signal,
        );
        const structured = result.structuredContent as
          | {
              results?: Array<{
                url?: string;
                title?: string | null;
                publish_date?: string | null;
                excerpts?: string[];
              }>;
            }
          | undefined;
        return (structured?.results ?? [])
          .filter((r) => typeof r.url === "string" && r.url.trim().length > 0)
          .map((r) => ({
            title: r.title?.trim() || r.url!,
            url: r.url!,
            snippet: Array.isArray(r.excerpts)
              ? r.excerpts.join("\n\n").trim()
              : "",
            ...(toIsoDateIfValid(r.publish_date)
              ? { publishedAt: toIsoDateIfValid(r.publish_date) }
              : {}),
          }));
      }

      case "tinyfish": {
        const headers: Record<string, string> = key
          ? { "X-API-Key": key }
          : { "X-TinyFish-Access-Mode": "keyless" };
        if (key) {
          const sessionId = await this.initializeTinyFishSession(
            headers,
            ctx.signal,
          );
          headers["Mcp-Session-Id"] = sessionId;
        }
        const result = await this.callMcpTool(
          "https://agent.tinyfish.ai/mcp",
          "search",
          { query: domainQuery },
          headers,
          provider,
          hasExplicitKey,
          ctx.signal,
        );
        const text = extractFirstTextContent(result);
        if (!text) return [];
        const parsed = JSON.parse(text) as {
          results?: Array<{ url?: string; title?: string; snippet?: string }>;
        };
        return (parsed.results ?? [])
          .filter((r) => typeof r.url === "string" && r.url.trim().length > 0)
          .map((r) => ({
            title: r.title?.trim() || r.url!,
            url: r.url!,
            snippet: r.snippet?.trim() ?? "",
          }));
      }
    }
  }

  private async initializeTinyFishSession(
    headers: Record<string, string>,
    signal: AbortSignal,
  ): Promise<string> {
    const endpoint = "https://agent.tinyfish.ai/mcp";
    let initRes: Response;
    try {
      initRes = await this.fetchFn(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          ...headers,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-06-18",
            capabilities: {},
            clientInfo: { name: "ned", version: "1.0" },
          },
        }),
        signal,
      });
    } catch (err) {
      throw new WebSearchProviderError(
        `tinyfish initialize failed: ${err instanceof Error ? err.message : String(err)}`,
        { cooldownMs: transientCooldownMs },
      );
    }
    if (!initRes.ok) {
      throw new WebSearchProviderError(
        `tinyfish initialize returned HTTP ${initRes.status}`,
        {
          status: initRes.status,
          isAuthError: initRes.status === 401 || initRes.status === 403,
        },
      );
    }
    await initRes.body?.cancel().catch(() => {});
    const sessionId = initRes.headers.get("mcp-session-id");
    if (!sessionId) {
      throw new WebSearchProviderError(
        "tinyfish initialize did not return Mcp-Session-Id",
        { cooldownMs: transientCooldownMs },
      );
    }
    await this.fetchChecked(
      endpoint,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          ...headers,
          "Mcp-Session-Id": sessionId,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          method: "notifications/initialized",
        }),
        signal,
      },
      "tinyfish",
      true,
    );
    return sessionId;
  }
}

function extractFirstTextContent(
  result: Record<string, unknown>,
): string | undefined {
  if (!Array.isArray(result.content)) return undefined;
  for (const item of result.content) {
    if (
      item &&
      typeof item === "object" &&
      typeof (item as Record<string, unknown>).text === "string"
    ) {
      return (item as Record<string, unknown>).text as string;
    }
  }
  return undefined;
}

function parseExaTextResults(text: string): WebSearchResultItem[] {
  return text.split(/\n\n---\n\n/).flatMap((block) => {
    const url = block.match(/^URL:\s*(.+)$/m)?.[1]?.trim();
    if (!url) return [];
    const title = block.match(/^Title:\s*(.+)$/m)?.[1]?.trim();
    const publishedText = block.match(/^Published:\s*(.+)$/m)?.[1]?.trim();
    const publishedAt = toIsoDateIfValid(publishedText);
    const snippet =
      block.match(/^(?:Highlights|Text):\s*\n?([\s\S]*)$/m)?.[1]?.trim() ?? "";
    return [
      {
        title: title && title !== "N/A" ? title : url,
        url,
        snippet,
        ...(publishedAt ? { publishedAt } : {}),
      },
    ];
  });
}

export function createWebSearchAccess(
  options?: WebSearchAccessOptions,
): WebSearchAccess {
  return new WebSearchAccess(options);
}

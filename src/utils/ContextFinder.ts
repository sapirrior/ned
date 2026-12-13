import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { canonicalProviderIds, resolveHomeDir } from "../constants/index.ts";
import { parseModelContextTag, stripModelContextTag } from "./Format.ts";
import { logger } from "./Logger.ts";

const modelsDevApiUrl = "https://models.dev/api.json";
const catalogFilename = "model_catalog.json";
const catalogTtlMs = 24 * 60 * 60 * 1000;
const fetchTimeoutMs = 5000;
const compatibleAssumedContext = 200_000;

const catalogProviderAliases: Readonly<Record<string, string>> = {
  nvidiaNim: "nvidia",
  vercelgateway: "vercel",
};

interface ModelCatalogFile {
  readonly last_refreshed: string;
  readonly models: Record<string, number>;
}

export interface FindModelContextOptions {
  readonly homeDir?: string;
  readonly catalogUrl?: string;
  readonly nowMs?: number;
  readonly fetchFn?: typeof fetch;
  readonly abortSignal?: AbortSignal;
}

function isValidCatalogFile(value: unknown): value is ModelCatalogFile {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  if (typeof candidate.last_refreshed !== "string") {
    return false;
  }
  if (
    !candidate.models ||
    typeof candidate.models !== "object" ||
    Array.isArray(candidate.models)
  ) {
    return false;
  }
  return true;
}

function isCatalogFresh(lastRefreshed: string, nowMs: number): boolean {
  const parsed = Date.parse(lastRefreshed);
  if (!Number.isFinite(parsed)) return false;
  return nowMs - parsed < catalogTtlMs;
}

function extractCompactCatalog(
  rawCatalog: unknown,
  nowMs: number,
): ModelCatalogFile {
  if (
    !rawCatalog ||
    typeof rawCatalog !== "object" ||
    Array.isArray(rawCatalog)
  ) {
    throw new Error("Invalid models.dev catalog payload.");
  }

  const models: Record<string, number> = {};
  for (const [providerId, providerEntry] of Object.entries(
    rawCatalog as Record<string, unknown>,
  )) {
    if (
      !providerEntry ||
      typeof providerEntry !== "object" ||
      Array.isArray(providerEntry)
    ) {
      continue;
    }
    const providerModels = (providerEntry as Record<string, unknown>).models;
    if (
      !providerModels ||
      typeof providerModels !== "object" ||
      Array.isArray(providerModels)
    ) {
      continue;
    }

    for (const [modelId, modelEntry] of Object.entries(
      providerModels as Record<string, unknown>,
    )) {
      if (
        !modelEntry ||
        typeof modelEntry !== "object" ||
        Array.isArray(modelEntry)
      ) {
        continue;
      }
      const limit = (modelEntry as Record<string, unknown>).limit;
      if (!limit || typeof limit !== "object" || Array.isArray(limit)) {
        continue;
      }
      const context = (limit as Record<string, unknown>).context;
      if (
        typeof context === "number" &&
        Number.isFinite(context) &&
        context > 0
      ) {
        models[`${providerId}/${modelId}`] = context;
      }
    }
  }

  return {
    last_refreshed: new Date(nowMs).toISOString(),
    models,
  };
}

async function readCachedCatalog(
  catalogPath: string,
): Promise<ModelCatalogFile | undefined> {
  try {
    const raw = await readFile(catalogPath, "utf8");
    const parsed: unknown = JSON.parse(raw);
    return isValidCatalogFile(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

async function writeCatalogAtomic(
  catalogPath: string,
  catalog: ModelCatalogFile,
): Promise<void> {
  await mkdir(dirname(catalogPath), { recursive: true });
  const tempPath = `${catalogPath}.tmp-${process.pid}-${Date.now()}`;
  await writeFile(tempPath, JSON.stringify(catalog), "utf8");
  await rename(tempPath, catalogPath);
}

async function loadOrRefreshCatalog(
  catalogPath: string,
  options: FindModelContextOptions,
): Promise<ModelCatalogFile | undefined> {
  const nowMs = options.nowMs ?? Date.now();
  const cached = await readCachedCatalog(catalogPath);
  if (cached && isCatalogFresh(cached.last_refreshed, nowMs)) {
    return cached;
  }

  if (options.abortSignal?.aborted) {
    return cached;
  }

  const fetchImpl = options.fetchFn ?? fetch;
  const url = options.catalogUrl ?? modelsDevApiUrl;
  const timeoutSignal = AbortSignal.timeout(fetchTimeoutMs);
  const signal = options.abortSignal
    ? AbortSignal.any([timeoutSignal, options.abortSignal])
    : timeoutSignal;

  try {
    const response = await fetchImpl(url, {
      signal,
    });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }
    const rawCatalog: unknown = await response.json();
    const freshCatalog = extractCompactCatalog(rawCatalog, nowMs);
    await writeCatalogAtomic(catalogPath, freshCatalog);
    return freshCatalog;
  } catch (err) {
    logger.warn(
      `Failed to refresh model catalog from ${url}: ${err instanceof Error ? err.message : String(err)}`,
      { subsystem: "engine" },
    );
    return cached;
  }
}

export async function findModelContextLimit(
  modelIdentifier: string,
  options: FindModelContextOptions = {},
): Promise<number | null> {
  const trimmed = modelIdentifier.trim();
  const manualLimit = parseModelContextTag(trimmed);
  if (manualLimit !== null) {
    return manualLimit;
  }

  const stripped = stripModelContextTag(trimmed);
  const slashIndex = stripped.indexOf("/");
  if (slashIndex <= 0 || slashIndex === stripped.length - 1) {
    return null;
  }

  const rawProvider = stripped.slice(0, slashIndex);
  const provider =
    canonicalProviderIds[rawProvider.toLowerCase()] ?? rawProvider;
  const modelId = stripped.slice(slashIndex + 1);

  if (provider === "compatible") {
    return compatibleAssumedContext;
  }

  const homeDir = resolveHomeDir(options.homeDir);
  const catalogPath = join(homeDir, catalogFilename);
  const catalog = await loadOrRefreshCatalog(catalogPath, options);
  if (!catalog) {
    return null;
  }

  const catalogProvider = catalogProviderAliases[provider] ?? provider;
  const directMatch = catalog.models[`${catalogProvider}/${modelId}`];
  if (
    typeof directMatch === "number" &&
    Number.isFinite(directMatch) &&
    directMatch > 0
  ) {
    return directMatch;
  }

  if (modelId.includes("/")) {
    const nestedMatch = catalog.models[modelId];
    if (
      typeof nestedMatch === "number" &&
      Number.isFinite(nestedMatch) &&
      nestedMatch > 0
    ) {
      return nestedMatch;
    }
  }

  return null;
}

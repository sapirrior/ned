import {
  canonicalProviderIds,
  defaultProviderBaseUrls,
  providerEnvKeys,
} from "../constants/index.ts";

export interface ProviderOverride {
  readonly apiKey?: string;
  readonly baseUrl?: string;
}

export type ProviderConfigMap = Readonly<Record<string, ProviderOverride>>;

export interface ResolvedProvider {
  readonly provider: string;
  readonly model: string;
  readonly modelId: string;
  readonly apiKey: string;
  readonly baseUrl: string;
}

function normalizeEnvPrefix(provider: string): string {
  return provider.toUpperCase().replace(/[^A-Z0-9]+/g, "_");
}

function readNonEmptyEnv(name: string): string | undefined {
  const value = Bun.env[name]?.trim();
  return value ? value : undefined;
}

export function resolveModelAndAuth(
  modelIdentifier: string,
  userConfig?: ProviderConfigMap,
): ResolvedProvider {
  const trimmed = modelIdentifier.trim();
  const slashIndex = trimmed.indexOf("/");
  if (slashIndex <= 0 || slashIndex === trimmed.length - 1) {
    throw new Error(
      `Invalid model format "${modelIdentifier}". Expected "provider/model_id".`,
    );
  }

  const rawProvider = trimmed.slice(0, slashIndex);
  const provider =
    canonicalProviderIds[rawProvider.toLowerCase()] ?? rawProvider;
  const model = trimmed.slice(slashIndex + 1);
  const modelId = `${provider}/${model}`;
  const envPrefix = normalizeEnvPrefix(provider);
  const override =
    userConfig?.[provider] ?? userConfig?.[rawProvider.toLowerCase()];

  let apiKey = override?.apiKey?.trim() || undefined;

  if (!apiKey) {
    const knownVars = providerEnvKeys[provider];
    if (knownVars) {
      for (const envName of knownVars) {
        apiKey = readNonEmptyEnv(envName);
        if (apiKey) break;
      }
    }
  }

  if (!apiKey) {
    apiKey =
      readNonEmptyEnv(`${envPrefix}_API_KEY`) ?? readNonEmptyEnv("NED_API_KEY");
  }

  if (!apiKey) {
    const expected =
      providerEnvKeys[provider]?.join(" or ") ?? `${envPrefix}_API_KEY`;
    throw new Error(
      `Missing credentials for provider "${provider}". Set ${expected} (or NED_API_KEY).`,
    );
  }

  const baseUrl =
    override?.baseUrl?.trim() ||
    readNonEmptyEnv(`${envPrefix}_BASE_URL`) ||
    readNonEmptyEnv("NED_BASE_URL") ||
    defaultProviderBaseUrls[provider];

  if (!baseUrl) {
    throw new Error(
      `Missing base URL for provider "${provider}". Set ${envPrefix}_BASE_URL (or NED_BASE_URL).`,
    );
  }

  return {
    provider,
    model,
    modelId,
    apiKey,
    baseUrl,
  };
}

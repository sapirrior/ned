import {
  canonicalProviderIds,
  defaultProviderBaseUrls,
  providerEnvKeys,
} from "../constants/index.ts";
import { stripModelContextTag } from "../utils/index.ts";

export interface ProviderOverride {
  readonly apiKey?: string;
  readonly baseUrl?: string;
}

export type ProviderConfigMap = Readonly<Record<string, ProviderOverride>>;

export interface ResolvedProvider {
  readonly provider: string;
  readonly model: string;
  readonly modelId: string;
  readonly configuredModelId: string;
  readonly apiKey: string;
  readonly baseUrl: string;
}

export interface ResolveAuthOptions {
  readonly providerConfig?: ProviderConfigMap;
  readonly compatibleBaseUrl?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

function normalizeEnvPrefix(provider: string): string {
  return provider.toUpperCase().replace(/[^A-Z0-9]+/g, "_");
}

function readNonEmptyEnv(
  env: Readonly<Record<string, string | undefined>>,
  name: string,
): string | undefined {
  const value = env[name]?.trim();
  return value ? value : undefined;
}

export function resolveModelAndAuth(
  modelIdentifier: string,
  optionsOrConfig?: ProviderConfigMap | ResolveAuthOptions,
): ResolvedProvider {
  const options: ResolveAuthOptions =
    optionsOrConfig &&
    ("providerConfig" in optionsOrConfig ||
      "compatibleBaseUrl" in optionsOrConfig ||
      "env" in optionsOrConfig)
      ? (optionsOrConfig as ResolveAuthOptions)
      : { providerConfig: optionsOrConfig as ProviderConfigMap | undefined };

  const env = options.env ?? Bun.env;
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
  const rawModel = trimmed.slice(slashIndex + 1);
  const model = stripModelContextTag(rawModel);
  if (!model) {
    throw new Error(
      `Invalid model format "${modelIdentifier}". Expected "provider/model_id".`,
    );
  }
  const configuredModelId = `${provider}/${rawModel}`;
  const modelId = `${provider}/${model}`;
  const envPrefix = normalizeEnvPrefix(provider);
  const override =
    options.providerConfig?.[provider] ??
    options.providerConfig?.[rawProvider.toLowerCase()];

  let apiKey = override?.apiKey?.trim() || undefined;

  if (!apiKey) {
    const knownVars = providerEnvKeys[provider];
    if (knownVars) {
      for (const envName of knownVars) {
        apiKey = readNonEmptyEnv(env, envName);
        if (apiKey) break;
      }
    }
  }

  if (!apiKey) {
    apiKey =
      readNonEmptyEnv(env, `${envPrefix}_API_KEY`) ??
      readNonEmptyEnv(env, "NED_API_KEY");
  }

  if (!apiKey) {
    const expected =
      providerEnvKeys[provider]?.join(" or ") ?? `${envPrefix}_API_KEY`;
    throw new Error(
      `Missing credentials for provider "${provider}". Set ${expected} (or NED_API_KEY).`,
    );
  }

  const baseUrl =
    provider === "compatible"
      ? override?.baseUrl?.trim() ||
        options.compatibleBaseUrl?.trim() ||
        defaultProviderBaseUrls.compatible
      : override?.baseUrl?.trim() || defaultProviderBaseUrls[provider];

  if (!baseUrl) {
    throw new Error(
      `Unsupported provider "${provider}". Use a built-in provider or "compatible/<model>" with compatible_base_url in settings.json.`,
    );
  }

  return {
    provider,
    model,
    modelId,
    configuredModelId,
    apiKey,
    baseUrl,
  };
}

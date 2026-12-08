import {
  canonicalProviderIds,
  defaultProviderBaseUrls,
  providerEnvKeys,
} from "../constants/index.ts";
import type { ProviderSettingsEntry } from "../settings/index.ts";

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

export interface ResolveAuthOptions {
  readonly providerConfig?: ProviderConfigMap;
  readonly providerSettings?: Readonly<Record<string, ProviderSettingsEntry>>;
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
      "providerSettings" in optionsOrConfig ||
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
  const model = trimmed.slice(slashIndex + 1);
  const modelId = `${provider}/${model}`;
  const envPrefix = normalizeEnvPrefix(provider);
  const override =
    options.providerConfig?.[provider] ??
    options.providerConfig?.[rawProvider.toLowerCase()];
  const settingsEntry =
    options.providerSettings?.[provider] ??
    options.providerSettings?.[rawProvider.toLowerCase()];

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
    override?.baseUrl?.trim() ||
    settingsEntry?.base_url?.trim() ||
    defaultProviderBaseUrls[provider];

  if (!baseUrl) {
    throw new Error(
      `Missing base URL for provider "${provider}". Configure providers.${provider}.base_url in settings.json.`,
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

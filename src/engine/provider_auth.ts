import {
  canonical_provider_ids,
  default_provider_base_urls,
  provider_env_keys,
} from "../constants/index.ts";

export interface provider_override {
  readonly api_key?: string;
  readonly base_url?: string;
}

export type provider_config_map = Readonly<Record<string, provider_override>>;

export interface resolved_provider {
  readonly provider: string;
  readonly model: string;
  readonly model_id: string;
  readonly api_key: string;
  readonly base_url: string;
}

function normalize_env_prefix(provider: string): string {
  return provider.toUpperCase().replace(/[^A-Z0-9]+/g, "_");
}

function read_non_empty_env(name: string): string | undefined {
  const value = Bun.env[name]?.trim();
  return value ? value : undefined;
}

export function resolve_model_and_auth(
  model_identifier: string,
  user_config?: provider_config_map,
): resolved_provider {
  const trimmed = model_identifier.trim();
  const slash_index = trimmed.indexOf("/");
  if (slash_index <= 0 || slash_index === trimmed.length - 1) {
    throw new Error(
      `Invalid model format "${model_identifier}". Expected "provider/model_id".`,
    );
  }

  const raw_provider = trimmed.slice(0, slash_index);
  const provider =
    canonical_provider_ids[raw_provider.toLowerCase()] ?? raw_provider;
  const model = trimmed.slice(slash_index + 1);
  const model_id = `${provider}/${model}`;
  const env_prefix = normalize_env_prefix(provider);
  const override =
    user_config?.[provider] ?? user_config?.[raw_provider.toLowerCase()];

  let api_key = override?.api_key?.trim() || undefined;

  if (!api_key) {
    const known_vars = provider_env_keys[provider];
    if (known_vars) {
      for (const env_name of known_vars) {
        api_key = read_non_empty_env(env_name);
        if (api_key) break;
      }
    }
  }

  if (!api_key) {
    api_key =
      read_non_empty_env(`${env_prefix}_API_KEY`) ??
      read_non_empty_env("NED_API_KEY");
  }

  if (!api_key) {
    const expected =
      provider_env_keys[provider]?.join(" or ") ?? `${env_prefix}_API_KEY`;
    throw new Error(
      `Missing credentials for provider "${provider}". Set ${expected} (or NED_API_KEY).`,
    );
  }

  const base_url =
    override?.base_url?.trim() ||
    read_non_empty_env(`${env_prefix}_BASE_URL`) ||
    read_non_empty_env("NED_BASE_URL") ||
    default_provider_base_urls[provider];

  if (!base_url) {
    throw new Error(
      `Missing base URL for provider "${provider}". Set ${env_prefix}_BASE_URL (or NED_BASE_URL).`,
    );
  }

  return {
    provider,
    model,
    model_id,
    api_key,
    base_url,
  };
}

import { chmod, mkdir, rename, rm } from "node:fs/promises";
import { dirname } from "node:path";
import {
  canonicalProviderIds,
  defaultCommandPrefix,
  defaultEffort,
  defaultEmbedColor,
  defaultMemoryCharLimit,
  defaultModel,
  defaultSchemaVersion,
  defaultUserCharLimit,
  resolveHomeDir,
} from "../constants/index.ts";
import {
  createDefaultSettings,
  type NedSettings,
  nedSettingsSchema,
  type ProviderSettingsEntry,
} from "./SettingsSchema.ts";

export interface SettingsStoreOptions {
  readonly homeDir?: string;
  readonly filePath?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

export function resolveSettingsPath(homeDir: string): string {
  const base = homeDir.replace(/\/+$/, "");
  return `${base}/settings.json`;
}

function parseOptionalPositiveInt(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const parsed = Number.parseInt(raw.trim(), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

function parseOptionalEmbedColor(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const cleaned = raw.trim().replace(/^#/, "");
  const parsed = Number.parseInt(cleaned, 16);
  return Number.isFinite(parsed) && parsed >= 0 && parsed <= 0xffffff
    ? parsed
    : undefined;
}

function normalizeEnvPrefix(provider: string): string {
  return provider.toUpperCase().replace(/[^A-Z0-9]+/g, "_");
}

function collectBootstrapProviders(
  env: Readonly<Record<string, string | undefined>>,
): Record<string, ProviderSettingsEntry> {
  const providers: Record<string, ProviderSettingsEntry> = {};
  const seenCanonical = new Set<string>(Object.values(canonicalProviderIds));

  for (const canonical of seenCanonical) {
    const prefix = normalizeEnvPrefix(canonical);
    const baseUrl = env[`${prefix}_BASE_URL`]?.trim();
    if (baseUrl) {
      providers[canonical] = { base_url: baseUrl };
    }
  }

  return providers;
}

function buildBootstrapSettings(
  env: Readonly<Record<string, string | undefined>>,
): NedSettings {
  const ownerId = env.NED_MASTER_ID?.trim() || "";
  if (!ownerId) {
    throw new Error(
      "Missing owner_id: settings.json does not exist and NED_MASTER_ID is not set.",
    );
  }

  const defaults = createDefaultSettings(ownerId);
  const candidate = {
    ...defaults,
    schema_version: defaultSchemaVersion,
    owner_id: ownerId,
    model: env.NED_MODEL?.trim() || defaultModel,
    effort: env.NED_EFFORT?.trim() || defaultEffort,
    command_prefix: env.NED_COMMAND_PREFIX?.trim() || defaultCommandPrefix,
    embed_color:
      parseOptionalEmbedColor(env.NED_EMBED_COLOR) ?? defaultEmbedColor,
    memory_char_limit:
      parseOptionalPositiveInt(env.NED_MEMORY_CHAR_LIMIT) ??
      defaultMemoryCharLimit,
    user_char_limit:
      parseOptionalPositiveInt(env.NED_USER_CHAR_LIMIT) ?? defaultUserCharLimit,
    providers: collectBootstrapProviders(env),
  };

  return nedSettingsSchema.parse(candidate);
}

async function ensureParentDir(filePath: string): Promise<void> {
  const dir = dirname(filePath);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700).catch(() => {});
}

async function writeJsonAtomically(
  filePath: string,
  payload: NedSettings,
): Promise<void> {
  await ensureParentDir(filePath);
  const tempPath = `${filePath}.tmp-${process.pid}-${crypto.randomUUID()}`;
  const serialized = `${JSON.stringify(payload, null, 2)}\n`;
  try {
    await Bun.write(tempPath, serialized);
    await chmod(tempPath, 0o600).catch(() => {});
    await rename(tempPath, filePath);
    await chmod(filePath, 0o600).catch(() => {});
  } catch (err) {
    await rm(tempPath, { force: true }).catch(() => {});
    throw err;
  }
}

export class SettingsStore {
  private readonly filePath: string;
  private current: NedSettings;
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(filePath: string, initial: NedSettings) {
    this.filePath = filePath;
    this.current = initial;
  }

  getSettings(): NedSettings {
    return this.current;
  }

  async update(patch: Partial<NedSettings>): Promise<NedSettings> {
    let updated!: NedSettings;
    const nextRun = this.writeQueue.then(async () => {
      const candidate = nedSettingsSchema.parse({
        ...this.current,
        ...patch,
      });
      await writeJsonAtomically(this.filePath, candidate);
      this.current = candidate;
      updated = candidate;
    });
    this.writeQueue = nextRun.catch(() => {});
    await nextRun;
    return updated;
  }
}

export async function createSettingsStore(
  options: SettingsStoreOptions = {},
): Promise<SettingsStore> {
  const homeDir = options.homeDir ?? resolveHomeDir();
  const filePath = options.filePath ?? resolveSettingsPath(homeDir);
  const env = options.env ?? Bun.env;

  const file = Bun.file(filePath);
  if (!(await file.exists())) {
    const bootstrapped = buildBootstrapSettings(env);
    await writeJsonAtomically(filePath, bootstrapped);
    return new SettingsStore(filePath, bootstrapped);
  }

  let parsedJson: unknown;
  try {
    parsedJson = await file.json();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(
      `Malformed settings.json at "${filePath}" (${msg}). Fix or remove the file; refusing to overwrite with defaults.`,
    );
  }

  const result = nedSettingsSchema.safeParse(parsedJson);
  if (!result.success) {
    const issues = result.error.issues
      .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
      .join("; ");
    throw new Error(`Invalid settings.json at "${filePath}": ${issues}`);
  }

  await chmod(filePath, 0o600).catch(() => {});
  return new SettingsStore(filePath, result.data);
}

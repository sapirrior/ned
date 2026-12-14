import { z } from "zod";
import { defaultWorkspaceMaxUploadBytes } from "../../constants/index.ts";

export const defaultApiHost = "127.0.0.1";
export const defaultApiPort = 8787;
export const defaultApiCommandPrefix = "!";
export const minApiTokenLength = 32;

const nonEmptyStringArray = z
  .array(z.string().trim().min(1))
  .max(20)
  .default([]);

export const apiConfigSchema = z
  .object({
    host: z
      .string()
      .trim()
      .min(1, "host must not be empty")
      .default(defaultApiHost),
    port: z.number().int().min(1).max(65535).default(defaultApiPort),
    command_prefix: z
      .string()
      .trim()
      .min(1, "command_prefix must not be empty")
      .max(8, "command_prefix must be at most 8 characters")
      .default(defaultApiCommandPrefix),
    allowed_hosts: nonEmptyStringArray,
    allowed_origins: nonEmptyStringArray,
    max_file_bytes: z
      .number()
      .int()
      .positive()
      .max(100 * 1024 * 1024)
      .default(defaultWorkspaceMaxUploadBytes),
  })
  .strict();

export type ApiConfig = z.infer<typeof apiConfigSchema>;

function parseCommaList(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

export function resolveApiToken(
  env: Readonly<Record<string, string | undefined>> = Bun.env,
): string {
  const token = env.NED_API_TOKEN?.trim() || "";
  if (!token) {
    throw new Error("Missing NED_API_TOKEN.");
  }
  if (token.length < minApiTokenLength) {
    throw new Error(
      `NED_API_TOKEN must be at least ${minApiTokenLength} characters.`,
    );
  }
  return token;
}

export function resolveApiConfig(
  slice: unknown,
  env: Readonly<Record<string, string | undefined>>,
): ApiConfig | undefined {
  if (slice !== undefined) {
    return apiConfigSchema.parse(slice);
  }

  const enabled = env.NED_API_ENABLED?.trim().toLowerCase() === "true";
  const hasToken = Boolean(env.NED_API_TOKEN?.trim());
  if (!enabled && !hasToken) {
    return undefined;
  }

  const rawPort = env.NED_API_PORT?.trim();
  const parsedPort = rawPort ? Number.parseInt(rawPort, 10) : defaultApiPort;
  if (
    rawPort &&
    (!Number.isFinite(parsedPort) || String(parsedPort) !== rawPort)
  ) {
    throw new Error(`Invalid NED_API_PORT: "${rawPort}"`);
  }

  return apiConfigSchema.parse({
    host: env.NED_API_HOST?.trim() || defaultApiHost,
    port: parsedPort,
    command_prefix: env.NED_COMMAND_PREFIX?.trim() || defaultApiCommandPrefix,
    allowed_hosts: parseCommaList(env.NED_API_ALLOWED_HOSTS),
    allowed_origins: parseCommaList(env.NED_API_ALLOWED_ORIGINS),
    max_file_bytes: defaultWorkspaceMaxUploadBytes,
  });
}

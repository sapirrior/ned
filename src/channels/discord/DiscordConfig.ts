import { z } from "zod";
import { defaultWorkspaceMaxUploadBytes } from "../../constants/index.ts";

export const discordConfigSchema = z
  .object({
    owner_id: z
      .string()
      .trim()
      .regex(/^\d{15,22}$/, "owner_id must be a valid Discord user snowflake"),
    command_prefix: z
      .string()
      .trim()
      .min(1, "command_prefix must not be empty")
      .max(8, "command_prefix must be at most 8 characters"),
    embed_color: z.number().int().min(0).max(0xffffff),
  })
  .strict();

export type DiscordConfig = z.infer<typeof discordConfigSchema>;

export const defaultDiscordCommandPrefix = "!";
export const defaultDiscordEmbedColor = 0xff92ac;
export const defaultDiscordMaxFileBytes = defaultWorkspaceMaxUploadBytes;

function parseOptionalEmbedColor(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const cleaned = raw.trim().replace(/^#/, "");
  const parsed = Number.parseInt(cleaned, 16);
  return Number.isFinite(parsed) && parsed >= 0 && parsed <= 0xffffff
    ? parsed
    : undefined;
}

export function resolveDiscordToken(
  env: Readonly<Record<string, string | undefined>> = Bun.env,
): string {
  return env.NED_DISCORD_TOKEN?.trim() || "";
}

export function resolveDiscordConfig(
  slice: unknown,
  env: Readonly<Record<string, string | undefined>>,
): DiscordConfig | undefined {
  if (slice !== undefined) {
    return discordConfigSchema.parse(slice);
  }

  const ownerId = env.NED_MASTER_DISCORD_ID?.trim() || "";
  if (!ownerId) {
    return undefined;
  }

  return discordConfigSchema.parse({
    owner_id: ownerId,
    command_prefix:
      env.NED_COMMAND_PREFIX?.trim() || defaultDiscordCommandPrefix,
    embed_color:
      parseOptionalEmbedColor(env.NED_EMBED_COLOR) ?? defaultDiscordEmbedColor,
  });
}

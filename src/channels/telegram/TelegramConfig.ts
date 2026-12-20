import { z } from "zod";
import { defaultWorkspaceMaxUploadBytes } from "../../constants/index.ts";

export const telegramConfigSchema = z
  .object({
    owner_id: z
      .string()
      .trim()
      .regex(/^\d{5,20}$/, "owner_id must be a valid Telegram numeric user ID"),
    command_prefix: z
      .string()
      .trim()
      .min(1, "command_prefix must not be empty")
      .max(8, "command_prefix must be at most 8 characters"),
  })
  .strict();

export type TelegramConfig = z.infer<typeof telegramConfigSchema>;

export const defaultTelegramCommandPrefix = "!";
export const defaultTelegramMaxFileBytes = Math.min(
  defaultWorkspaceMaxUploadBytes,
  20 * 1024 * 1024,
);

export function resolveTelegramToken(
  env: Readonly<Record<string, string | undefined>> = Bun.env,
): string {
  return env.NED_TELEGRAM_TOKEN?.trim() || "";
}

export function resolveTelegramConfig(
  slice: unknown,
  env: Readonly<Record<string, string | undefined>>,
): TelegramConfig | undefined {
  if (slice !== undefined) {
    return telegramConfigSchema.parse(slice);
  }

  const ownerId = env.NED_MASTER_TELEGRAM_ID?.trim() || "";
  if (!ownerId) {
    return undefined;
  }

  return telegramConfigSchema.parse({
    owner_id: ownerId,
    command_prefix:
      env.NED_COMMAND_PREFIX?.trim() || defaultTelegramCommandPrefix,
  });
}

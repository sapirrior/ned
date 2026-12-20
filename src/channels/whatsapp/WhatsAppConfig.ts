import { z } from "zod";
import { defaultWorkspaceMaxUploadBytes } from "../../constants/index.ts";

export const whatsappConfigSchema = z
  .object({
    owner_id: z
      .string()
      .trim()
      .regex(
        /^\d{7,15}$/,
        "owner_id must be a digits-only WhatsApp phone number with country code (7-15 digits)",
      ),
    command_prefix: z
      .string()
      .trim()
      .min(1, "command_prefix must not be empty")
      .max(8, "command_prefix must be at most 8 characters"),
  })
  .strict();

export type WhatsAppConfig = z.infer<typeof whatsappConfigSchema>;

export const defaultWhatsAppCommandPrefix = "!";
export const defaultWhatsAppMaxFileBytes = defaultWorkspaceMaxUploadBytes;

export function resolveWhatsAppAuthFilePath(homeDir: string): string {
  const base = homeDir.replace(/\/+$/, "");
  return `${base}/.whatsapp_auth`;
}

export function resolveWhatsAppConfig(
  slice: unknown,
  env: Readonly<Record<string, string | undefined>>,
): WhatsAppConfig | undefined {
  if (slice !== undefined) {
    return whatsappConfigSchema.parse(slice);
  }

  const rawOwner = env.NED_MASTER_WHATSAPP_ID?.trim() || "";
  if (!rawOwner) {
    return undefined;
  }

  const digitsOnly = rawOwner.replace(/[^\d]/g, "");
  return whatsappConfigSchema.parse({
    owner_id: digitsOnly,
    command_prefix:
      env.NED_COMMAND_PREFIX?.trim() || defaultWhatsAppCommandPrefix,
  });
}

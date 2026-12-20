import type { AgentReasoningLevel } from "@amaranthic/hernex";
import { z } from "zod";
import {
  defaultAutomodModel,
  defaultEffort,
  defaultModel,
  defaultPendingContextMaxChars,
  defaultPendingContextMaxItems,
  defaultPendingMessageCharLimit,
  defaultSchemaVersion,
  defaultWorkspaceMaxReadBytes,
  defaultWorkspaceMaxUploadBytes,
  defaultWorkspaceMaxWriteBytes,
  validEfforts,
} from "../constants/index.ts";

const reasoningTuple = validEfforts as unknown as readonly [
  AgentReasoningLevel,
  ...AgentReasoningLevel[],
];

const httpUrlSchema = z
  .string()
  .trim()
  .url()
  .refine(
    (value) => value.startsWith("http://") || value.startsWith("https://"),
    "base_url must use http:// or https://",
  );

export const nedSettingsSchema = z
  .object({
    schema_version: z.literal(defaultSchemaVersion),
    model: z.string().trim().min(1, "model must not be empty"),
    automod_model: z.string().trim().min(1, "automod_model must not be empty"),
    browser_use: z.boolean().default(false),
    effort: z.enum(reasoningTuple),
    channels: z.record(z.string(), z.unknown()),
    pending_message_char_limit: z.number().int().positive().max(20_000),
    pending_context_max_items: z.number().int().positive().max(100),
    pending_context_max_chars: z.number().int().positive().max(100_000),
    workspace_max_upload_bytes: z
      .number()
      .int()
      .positive()
      .max(100 * 1024 * 1024),
    workspace_max_read_bytes: z
      .number()
      .int()
      .positive()
      .max(10 * 1024 * 1024),
    workspace_max_write_bytes: z
      .number()
      .int()
      .positive()
      .max(50 * 1024 * 1024),
    compatible_base_url: httpUrlSchema.optional(),
  })
  .strict();

export type NedSettings = z.infer<typeof nedSettingsSchema>;

export function isValidEffort(value: string): value is AgentReasoningLevel {
  return validEfforts.includes(value as AgentReasoningLevel);
}

export function createDefaultSettings(): NedSettings {
  return {
    schema_version: defaultSchemaVersion,
    model: defaultModel,
    automod_model: defaultAutomodModel,
    browser_use: false,
    effort: defaultEffort,
    channels: {},
    pending_message_char_limit: defaultPendingMessageCharLimit,
    pending_context_max_items: defaultPendingContextMaxItems,
    pending_context_max_chars: defaultPendingContextMaxChars,
    workspace_max_upload_bytes: defaultWorkspaceMaxUploadBytes,
    workspace_max_read_bytes: defaultWorkspaceMaxReadBytes,
    workspace_max_write_bytes: defaultWorkspaceMaxWriteBytes,
  };
}

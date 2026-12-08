import type { AgentReasoningLevel } from "@amaranthic/hernex";
import { z } from "zod";
import {
  defaultCommandPrefix,
  defaultEffort,
  defaultEmbedColor,
  defaultMaxTasks,
  defaultMemoryCharLimit,
  defaultModel,
  defaultPendingContextMaxChars,
  defaultPendingContextMaxItems,
  defaultPendingMessageCharLimit,
  defaultSchemaVersion,
  defaultTaskMinimumIntervalMinutes,
  defaultTaskPollIntervalMs,
  defaultUserCharLimit,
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

export const providerSettingsEntrySchema = z
  .object({
    base_url: httpUrlSchema.optional(),
  })
  .strict();

export type ProviderSettingsEntry = z.infer<typeof providerSettingsEntrySchema>;

export const nedSettingsSchema = z
  .object({
    schema_version: z.literal(defaultSchemaVersion),
    owner_id: z
      .string()
      .trim()
      .regex(/^\d{15,22}$/, "owner_id must be a valid Discord user snowflake"),
    model: z.string().trim().min(1, "model must not be empty"),
    effort: z.enum(reasoningTuple),
    command_prefix: z
      .string()
      .trim()
      .min(1, "command_prefix must not be empty")
      .max(8, "command_prefix must be at most 8 characters"),
    embed_color: z.number().int().min(0).max(0xffffff),
    memory_char_limit: z.number().int().positive().max(100_000),
    user_char_limit: z.number().int().positive().max(100_000),
    pending_message_char_limit: z.number().int().positive().max(20_000),
    pending_context_max_items: z.number().int().positive().max(100),
    pending_context_max_chars: z.number().int().positive().max(100_000),
    max_tasks: z.number().int().positive().max(100),
    task_poll_interval_ms: z.number().int().min(1000).max(3_600_000),
    task_minimum_interval_minutes: z.number().int().min(30).max(10_080),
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
    providers: z.record(z.string().min(1), providerSettingsEntrySchema),
  })
  .strict();

export type NedSettings = z.infer<typeof nedSettingsSchema>;

export function isValidEffort(value: string): value is AgentReasoningLevel {
  return validEfforts.includes(value as AgentReasoningLevel);
}

export function createDefaultSettings(ownerId: string): NedSettings {
  return {
    schema_version: defaultSchemaVersion,
    owner_id: ownerId,
    model: defaultModel,
    effort: defaultEffort,
    command_prefix: defaultCommandPrefix,
    embed_color: defaultEmbedColor,
    memory_char_limit: defaultMemoryCharLimit,
    user_char_limit: defaultUserCharLimit,
    pending_message_char_limit: defaultPendingMessageCharLimit,
    pending_context_max_items: defaultPendingContextMaxItems,
    pending_context_max_chars: defaultPendingContextMaxChars,
    max_tasks: defaultMaxTasks,
    task_poll_interval_ms: defaultTaskPollIntervalMs,
    task_minimum_interval_minutes: defaultTaskMinimumIntervalMinutes,
    workspace_max_upload_bytes: defaultWorkspaceMaxUploadBytes,
    workspace_max_read_bytes: defaultWorkspaceMaxReadBytes,
    workspace_max_write_bytes: defaultWorkspaceMaxWriteBytes,
    providers: {},
  };
}

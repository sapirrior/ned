import type { AgentReasoningLevel } from "@amaranthic/hernex";
import { z } from "zod";
import {
  defaultAutomodModel,
  defaultEffort,
  defaultMaxActiveWorkers,
  defaultMaxTasks,
  defaultMaxWorkers,
  defaultMediaModel,
  defaultMemoryCharLimit,
  defaultModel,
  defaultPendingContextMaxChars,
  defaultPendingContextMaxItems,
  defaultPendingMessageCharLimit,
  defaultSchemaVersion,
  defaultTaskMinimumIntervalMinutes,
  defaultTaskPollIntervalMs,
  defaultUserCharLimit,
  defaultWorkerMaxSteps,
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
    media_model: z
      .string()
      .trim()
      .min(1, "media_model must not be empty")
      .default(defaultMediaModel),
    automod_model: z.string().trim().min(1, "automod_model must not be empty"),
    browser_use: z.boolean().default(false),
    effort: z.enum(reasoningTuple),
    channels: z.record(z.string(), z.unknown()),
    memory_char_limit: z.number().int().positive().max(100_000),
    user_char_limit: z.number().int().positive().max(100_000),
    pending_message_char_limit: z.number().int().positive().max(20_000),
    pending_context_max_items: z.number().int().positive().max(100),
    pending_context_max_chars: z.number().int().positive().max(100_000),
    max_tasks: z.number().int().positive().max(100),
    task_poll_interval_ms: z.number().int().min(1000).max(3_600_000),
    task_minimum_interval_minutes: z.number().int().min(30).max(10_080),
    max_workers: z.number().int().positive().max(100),
    max_active_workers: z.number().int().positive().max(20),
    worker_max_steps: z.number().int().min(5).max(100),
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
    media_model: defaultMediaModel,
    automod_model: defaultAutomodModel,
    browser_use: false,
    effort: defaultEffort,
    channels: {},
    memory_char_limit: defaultMemoryCharLimit,
    user_char_limit: defaultUserCharLimit,
    pending_message_char_limit: defaultPendingMessageCharLimit,
    pending_context_max_items: defaultPendingContextMaxItems,
    pending_context_max_chars: defaultPendingContextMaxChars,
    max_tasks: defaultMaxTasks,
    task_poll_interval_ms: defaultTaskPollIntervalMs,
    task_minimum_interval_minutes: defaultTaskMinimumIntervalMinutes,
    max_workers: defaultMaxWorkers,
    max_active_workers: defaultMaxActiveWorkers,
    worker_max_steps: defaultWorkerMaxSteps,
    workspace_max_upload_bytes: defaultWorkspaceMaxUploadBytes,
    workspace_max_read_bytes: defaultWorkspaceMaxReadBytes,
    workspace_max_write_bytes: defaultWorkspaceMaxWriteBytes,
  };
}

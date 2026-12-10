import type { AgentTool, ToolExecutionContext } from "@amaranthic/hernex";
import { z } from "zod";
import { defaultTaskMinimumIntervalMinutes } from "../constants/index.ts";
import type { TaskRecord, TaskStore } from "../tasks/index.ts";

export const taskToolInputSchema = z.object({
  action: z.enum(["list", "create", "update", "delete"]),
  id: z
    .string()
    .optional()
    .describe("Task ID (required for update and delete)."),
  title: z
    .string()
    .optional()
    .describe("Optional short human-readable label for the task."),
  enabled: z
    .boolean()
    .optional()
    .describe("Whether the task is active (true) or paused (false)."),
  time_utc: z
    .string()
    .optional()
    .describe(
      "Next due time in strict ISO-8601 UTC ending in 'Z' (required for create unless cron is set).",
    ),
  once: z
    .boolean()
    .optional()
    .describe(
      "true for one-time execution, false for interval repeating (required for create unless cron is set).",
    ),
  cron: z
    .string()
    .optional()
    .describe(
      "Optional 5-field cron expression (minute hour day month weekday) for calendar/timezone schedules.",
    ),
  time_zone: z
    .string()
    .optional()
    .describe(
      "Optional IANA time zone for cron schedules (e.g. 'America/New_York', defaults to 'UTC').",
    ),
  prompt: z
    .string()
    .optional()
    .describe("Instruction delivered when the task becomes due."),
});

export type TaskToolInput = z.infer<typeof taskToolInputSchema>;

export interface TaskToolOptions {
  readonly store: TaskStore;
  readonly minimumIntervalMinutes?: number;
}

export interface TaskToolOutput {
  readonly ok: boolean;
  readonly action: "list" | "create" | "update" | "delete";
  readonly tasks?: readonly TaskRecord[];
  readonly task?: TaskRecord;
  readonly created?: boolean;
  readonly max_tasks?: number;
  readonly minimum_interval_minutes?: number;
  readonly error?: string;
}

export function createTaskTool(
  options: TaskToolOptions,
): AgentTool<typeof taskToolInputSchema, TaskToolOutput> {
  const minInterval =
    options.minimumIntervalMinutes ?? defaultTaskMinimumIntervalMinutes;

  return {
    name: "task",
    description:
      "Manage Ned scheduled prompts persisted (create, list, update, delete). " +
      "Call time first to get current UTC/local time. Use either time_utc + once (one-off or >= " +
      `${minInterval}m post-completion repeat), or cron + time_zone for calendar schedules. ` +
      "Supports title and enabled (true/false) to pause/resume. Scheduled prompts run in this same main conversation as 'Task: <prompt>'.",
    inputSchema: taskToolInputSchema,

    async execute(
      parameters: TaskToolInput,
      _context: ToolExecutionContext,
    ): Promise<TaskToolOutput> {
      const action = parameters.action;

      try {
        if (action === "list") {
          return {
            ok: true,
            action,
            tasks: options.store.list(),
            max_tasks: options.store.limit,
            minimum_interval_minutes: minInterval,
          };
        }

        if (action === "create") {
          if (!parameters.prompt) {
            return {
              ok: false,
              action,
              error: "create requires prompt.",
            };
          }
          if (
            !parameters.cron &&
            (!parameters.time_utc || parameters.once === undefined)
          ) {
            return {
              ok: false,
              action,
              error: "create requires either cron, or both time_utc and once.",
            };
          }
          const created = await options.store.create({
            title: parameters.title,
            enabled: parameters.enabled,
            time_utc: parameters.time_utc,
            once: parameters.once,
            cron: parameters.cron,
            time_zone: parameters.time_zone,
            prompt: parameters.prompt,
            minimumIntervalMinutes: minInterval,
          });
          return {
            ok: true,
            action,
            task: created.task,
            created: created.created,
          };
        }

        if (action === "update") {
          if (!parameters.id?.trim()) {
            return {
              ok: false,
              action,
              error: "update requires an existing task id.",
            };
          }
          if (
            parameters.title === undefined &&
            parameters.enabled === undefined &&
            parameters.time_utc === undefined &&
            parameters.once === undefined &&
            parameters.cron === undefined &&
            parameters.time_zone === undefined &&
            parameters.prompt === undefined
          ) {
            return {
              ok: false,
              action,
              error:
                "update requires at least one of title, enabled, time_utc, once, cron, time_zone, or prompt.",
            };
          }
          const updated = await options.store.update({
            id: parameters.id.trim(),
            title: parameters.title,
            enabled: parameters.enabled,
            time_utc: parameters.time_utc,
            once: parameters.once,
            cron: parameters.cron,
            time_zone: parameters.time_zone,
            prompt: parameters.prompt,
            minimumIntervalMinutes: minInterval,
          });
          return {
            ok: true,
            action,
            task: updated,
          };
        }

        if (!parameters.id?.trim()) {
          return {
            ok: false,
            action,
            error: "delete requires an existing task id.",
          };
        }
        const deleted = await options.store.delete(parameters.id.trim());
        return {
          ok: true,
          action,
          task: deleted,
        };
      } catch (err) {
        return {
          ok: false,
          action,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    },
  };
}

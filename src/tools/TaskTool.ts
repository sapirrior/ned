import type { AgentTool, ToolExecutionContext } from "@amaranthic/hernex";
import { z } from "zod";
import { defaultTaskMinimumIntervalMinutes } from "../constants/index.ts";
import type { TaskRecord, TaskStore } from "../tasks/index.ts";

export const taskToolInputSchema = z.object({
  action: z.enum(["create", "list", "update", "delete"]),
  id: z
    .string()
    .optional()
    .describe("Existing task ID (required for update and delete)."),
  time_utc: z
    .string()
    .optional()
    .describe(
      "Next scheduled UTC instant as strict ISO-8601 ending in 'Z' (e.g. '2026-12-08T12:30:00.000Z').",
    ),
  once: z
    .boolean()
    .optional()
    .describe(
      "true for one-time execution, false for recurring execution (at least 30 minutes after each completion).",
    ),
  prompt: z
    .string()
    .optional()
    .describe("Instruction sent to Ned as 'Task: <prompt>' when due."),
});

export type TaskToolInput = z.infer<typeof taskToolInputSchema>;

export interface TaskToolOutput {
  readonly ok: boolean;
  readonly action: TaskToolInput["action"];
  readonly task?: TaskRecord;
  readonly created?: boolean;
  readonly tasks?: readonly TaskRecord[];
  readonly max_tasks?: number;
  readonly minimum_interval_minutes?: number;
  readonly error?: string;
}

export interface TaskToolOptions {
  readonly store: TaskStore;
  readonly minimumIntervalMinutes?: number;
}

export function createTaskTool(
  options: TaskToolOptions,
): AgentTool<typeof taskToolInputSchema, TaskToolOutput> {
  const minInterval =
    options.minimumIntervalMinutes ?? defaultTaskMinimumIntervalMinutes;

  return {
    name: "task",
    description:
      "Manage Ned scheduled prompts persisted in tasks.json (create, list, update, delete). " +
      "Call time first to get current UTC time. time_utc must be strict ISO-8601 UTC ending in 'Z'. " +
      `once=true runs once; once=false repeats at least ${minInterval} minutes after each completion. ` +
      "Scheduled prompts run in this same main conversation as 'Task: <prompt>'.",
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
          if (
            !parameters.time_utc ||
            parameters.once === undefined ||
            !parameters.prompt
          ) {
            return {
              ok: false,
              action,
              error: "create requires time_utc, once, and prompt.",
            };
          }
          const created = await options.store.create({
            time_utc: parameters.time_utc,
            once: parameters.once,
            prompt: parameters.prompt,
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
            parameters.time_utc === undefined &&
            parameters.once === undefined &&
            parameters.prompt === undefined
          ) {
            return {
              ok: false,
              action,
              error:
                "update requires at least one of time_utc, once, or prompt.",
            };
          }
          const updated = await options.store.update({
            id: parameters.id.trim(),
            time_utc: parameters.time_utc,
            once: parameters.once,
            prompt: parameters.prompt,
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

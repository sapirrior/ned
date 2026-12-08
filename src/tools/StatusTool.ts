import type { AgentTool, ToolExecutionContext } from "@amaranthic/hernex";
import { z } from "zod";

export type BotPresenceStatus = "online" | "idle" | "dnd" | "invisible";
export type BotActivityType =
  "playing" | "watching" | "listening" | "competing";

export interface StatusUpdateRequest {
  readonly status?: BotPresenceStatus;
  readonly activityName?: string;
  readonly activityType?: BotActivityType;
  readonly clearActivity?: boolean;
}

export interface StatusUpdateResult {
  readonly ok: boolean;
  readonly status?: BotPresenceStatus;
  readonly activity_name?: string;
  readonly activity_type?: BotActivityType;
  readonly cleared?: boolean;
  readonly unchanged?: boolean;
  readonly error?: string;
}

export interface StatusController {
  setStatus(
    request: StatusUpdateRequest,
  ): Promise<StatusUpdateResult> | StatusUpdateResult;
}

export const statusToolInputSchema = z.object({
  status: z
    .enum(["online", "idle", "dnd", "invisible"])
    .optional()
    .describe("Bot online status: online, idle, dnd, or invisible."),
  activity_name: z
    .string()
    .optional()
    .describe("Short activity text (1-128 chars), e.g. 'your reminders'."),
  activity_type: z
    .enum(["playing", "watching", "listening", "competing"])
    .optional()
    .describe("Activity type when activity_name is set (defaults to playing)."),
  clear_activity: z
    .boolean()
    .optional()
    .describe("Set true to clear the current activity."),
});

export type StatusToolInput = z.infer<typeof statusToolInputSchema>;

export interface StatusToolOptions {
  readonly getController: () => StatusController | undefined;
}

export function createStatusTool(
  options: StatusToolOptions,
): AgentTool<typeof statusToolInputSchema, StatusUpdateResult> {
  return {
    name: "status",
    description:
      "Update Ned's own Discord bot presence (online/idle/dnd/invisible and optional playing/watching/listening/competing activity). " +
      "Cannot edit username or avatar.",
    inputSchema: statusToolInputSchema,

    async execute(
      parameters: StatusToolInput,
      _context: ToolExecutionContext,
    ): Promise<StatusUpdateResult> {
      const activityName = parameters.activity_name?.trim();
      const clearActivity = parameters.clear_activity === true;

      if (parameters.status === undefined && !activityName && !clearActivity) {
        return {
          ok: false,
          error:
            "Provide at least one of status, activity_name, or clear_activity=true.",
        };
      }

      if (clearActivity && activityName) {
        return {
          ok: false,
          error: "Cannot combine clear_activity=true with activity_name.",
        };
      }

      if (parameters.activity_type && !activityName) {
        return {
          ok: false,
          error: "activity_type requires activity_name.",
        };
      }

      if (activityName && activityName.length > 128) {
        return {
          ok: false,
          error: "activity_name must be at most 128 characters.",
        };
      }

      const controller = options.getController();
      if (!controller) {
        return {
          ok: false,
          error: "Discord status controller is not available.",
        };
      }

      try {
        return await controller.setStatus({
          status: parameters.status,
          activityName: activityName || undefined,
          activityType: activityName
            ? (parameters.activity_type ?? "playing")
            : undefined,
          clearActivity,
        });
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    },
  };
}

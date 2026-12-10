import type { AgentTool } from "@amaranthic/hernex";
import { z } from "zod";
import type { WorkerReportSink } from "../contracts/index.ts";

export const workerReportToolInputSchema = z.object({
  action: z.enum(["ask", "update"]),
  message: z
    .string()
    .trim()
    .min(1)
    .max(4000)
    .describe(
      "Question for the orchestrator when action is 'ask', or a brief milestone update when action is 'update'.",
    ),
});

export type WorkerReportToolInput = z.infer<typeof workerReportToolInputSchema>;

export interface WorkerReportToolOutput {
  readonly ok: boolean;
  readonly action: "ask" | "update";
  readonly status: "paused_for_reply" | "sent";
  readonly error?: string;
}

export function createWorkerReportTool(
  sink: WorkerReportSink,
): AgentTool<typeof workerReportToolInputSchema, WorkerReportToolOutput> {
  return {
    name: "worker_report",
    description:
      "Communicate with the main orchestrator (Ned). Use action 'ask' when blocked, confused, or needing confirmation before a consequential step (this pauses your run until Ned replies). Use action 'update' sparingly for major milestones.",
    inputSchema: workerReportToolInputSchema,
    execute: async (parameters: WorkerReportToolInput) => {
      const message = parameters.message.trim();
      if (!message) {
        return {
          ok: false,
          action: parameters.action,
          status: "sent",
          error: "message must not be empty.",
        };
      }

      if (parameters.action === "ask") {
        await sink.ask(message);
        return {
          ok: true,
          action: "ask",
          status: "paused_for_reply",
        };
      }

      await sink.update(message);
      return {
        ok: true,
        action: "update",
        status: "sent",
      };
    },
  };
}

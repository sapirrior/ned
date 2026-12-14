import type { AgentTool } from "@amaranthic/hernex";
import { z } from "zod";
import type { WorkerControl, WorkerRecord } from "../contracts/index.ts";

export const workerToolInputSchema = z.object({
  action: z.enum(["spawn", "list", "status", "message", "stop", "delete"]),
  id: z
    .string()
    .optional()
    .describe(
      "Worker ID (required for status, message, stop, and delete actions).",
    ),
  title: z
    .string()
    .optional()
    .describe("Short human-readable worker title (required for spawn)."),
  prompt: z
    .string()
    .optional()
    .describe(
      "Self-contained task brief for spawn, or follow-up/answer/wakeup message for message.",
    ),
  max_steps: z
    .number()
    .int()
    .min(5)
    .max(100)
    .optional()
    .describe("Optional per-turn step limit override for spawn (default 30)."),
});

export type WorkerToolInput = z.infer<typeof workerToolInputSchema>;

export interface WorkerToolOutput {
  readonly ok: boolean;
  readonly action: "spawn" | "list" | "status" | "message" | "stop" | "delete";
  readonly worker?: WorkerRecord;
  readonly workers?: readonly WorkerRecord[];
  readonly latest_message?: string;
  readonly delivery?: "resumed" | "injected";
  readonly active_count?: number;
  readonly max_active?: number;
  readonly total_count?: number;
  readonly max_workers?: number;
  readonly error?: string;
}

export function createWorkerTool(
  control: WorkerControl,
): AgentTool<typeof workerToolInputSchema, WorkerToolOutput> {
  return {
    name: "worker",
    description:
      "Spawn and manage isolated background workers ('spawn', 'list', 'status', 'message', 'stop', 'delete'). " +
      "Delegate substantial multi-source research, large workspace/media processing, or parallel subtasks rather than quick direct lookups. " +
      "Workers run asynchronously in isolated threads with safe local/research tools only (no mcp, browser, memory, task, worker, or artifact) and report back via <worker_event>.",
    inputSchema: workerToolInputSchema,
    execute: async (parameters: WorkerToolInput) => {
      const action = parameters.action;

      if (action === "list") {
        const workers = control.list();
        const activeCount = workers.filter(
          (w) => w.status === "running",
        ).length;
        return {
          ok: true,
          action,
          workers,
          active_count: activeCount,
          max_active: control.maxActiveWorkers,
          total_count: workers.length,
          max_workers: control.maxWorkers,
        };
      }

      if (action === "spawn") {
        const title = parameters.title?.trim();
        const prompt = parameters.prompt?.trim();
        if (!title || !prompt) {
          return {
            ok: false,
            action,
            error: "spawn requires both non-empty title and prompt.",
          };
        }
        try {
          const worker = await control.spawn({
            title,
            prompt,
            maxSteps: parameters.max_steps,
          });
          return { ok: true, action, worker };
        } catch (err) {
          return {
            ok: false,
            action,
            error: err instanceof Error ? err.message : String(err),
          };
        }
      }

      const id = parameters.id?.trim();
      if (!id) {
        return {
          ok: false,
          action,
          error: `${action} requires id.`,
        };
      }

      if (action === "status") {
        const detail = await control.getStatus(id);
        if (!detail) {
          return {
            ok: false,
            action,
            error: `Worker "${id}" was not found.`,
          };
        }
        return {
          ok: true,
          action,
          worker: detail.worker,
          ...(detail.latestMessage
            ? { latest_message: detail.latestMessage }
            : {}),
        };
      }

      if (action === "message") {
        const prompt = parameters.prompt?.trim();
        if (!prompt) {
          return {
            ok: false,
            action,
            error: "message requires non-empty prompt.",
          };
        }
        const result = await control.sendMessage({ id, prompt });
        return {
          ok: result.ok,
          action,
          ...(result.worker ? { worker: result.worker } : {}),
          ...(result.action ? { delivery: result.action } : {}),
          ...(result.error ? { error: result.error } : {}),
        };
      }

      if (action === "stop") {
        const result = await control.stop(id);
        return {
          ok: result.ok,
          action,
          ...(result.worker ? { worker: result.worker } : {}),
          ...(result.error ? { error: result.error } : {}),
        };
      }

      const result = await control.delete(id);
      return {
        ok: result.ok,
        action,
        ...(result.deleted ? { worker: result.deleted } : {}),
        ...(result.error ? { error: result.error } : {}),
      };
    },
  };
}

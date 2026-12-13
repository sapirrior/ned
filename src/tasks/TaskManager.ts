import type { TurnFinishReason } from "@amaranthic/hernex";
import {
  defaultTaskMinimumIntervalMinutes,
  defaultTaskPollIntervalMs,
} from "../constants/index.ts";
import type { TurnOutput } from "../contracts/index.ts";
import type { TurnCoordinator } from "../engine/index.ts";
import { logger } from "../utils/index.ts";
import { computeNextCronUtc } from "./CronSchedule.ts";
import {
  parseStrictUtcIso,
  type TaskRecord,
  type TaskStore,
} from "./TaskStore.ts";

export interface TaskManagerOptions {
  readonly store: TaskStore;
  readonly coordinator: TurnCoordinator;
  readonly getOutput: () => TurnOutput | undefined;
  readonly pollIntervalMs?: number;
  readonly minimumIntervalMinutes?: number;
}

const incompleteLimitReasons = new Set<TurnFinishReason>([
  "maxSteps",
  "lengthExceeded",
  "contentFilter",
]);

export function computeNextRecurringUtc(
  previousDueIso: string,
  completionMs: number,
  minimumIntervalMinutes: number,
): string {
  const intervalMs = Math.max(30, minimumIntervalMinutes) * 60_000;
  const previousDueMs = parseStrictUtcIso(previousDueIso);
  const nextMs = Math.max(
    previousDueMs + intervalMs,
    completionMs + intervalMs,
  );
  return new Date(nextMs).toISOString();
}

export function formatScheduledTaskPrompt(task: TaskRecord): string {
  const scheduleType = task.cron
    ? `recurring cron (${task.cron}, ${task.time_zone ?? "UTC"})`
    : task.once
      ? "one-time"
      : "recurring interval";
  return [
    "[Scheduled Task Due Now]",
    ...(task.title ? [`Title: ${task.title}`] : []),
    `Schedule: ${scheduleType} (due ${task.time_utc})`,
    `Instruction: ${task.prompt}`,
    "",
    "Execute this instruction now (using tools if needed) and send a concise, natural standalone message directly to the owner. Do not mention the scheduler, task IDs, or that a task triggered.",
  ].join("\n");
}

export class TaskManager {
  private readonly store: TaskStore;
  private readonly coordinator: TurnCoordinator;
  private readonly getOutput: () => TurnOutput | undefined;
  private readonly pollIntervalMs: number;
  private readonly minimumIntervalMinutes: number;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private running = false;
  private tickInFlight = false;
  private readonly retryNotBefore = new Map<string, number>();

  constructor(options: TaskManagerOptions) {
    this.store = options.store;
    this.coordinator = options.coordinator;
    this.getOutput = options.getOutput;
    this.pollIntervalMs = options.pollIntervalMs ?? defaultTaskPollIntervalMs;
    this.minimumIntervalMinutes = Math.max(
      30,
      options.minimumIntervalMinutes ?? defaultTaskMinimumIntervalMinutes,
    );
  }

  get isRunning(): boolean {
    return this.running;
  }

  get minIntervalMinutes(): number {
    return this.minimumIntervalMinutes;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    logger.info("Task scheduler started.", { subsystem: "tasks" });
    this.scheduleNextTick();
  }

  stop(): void {
    this.running = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    logger.info("Task scheduler stopped.", { subsystem: "tasks" });
  }

  private scheduleNextTick(): void {
    if (!this.running) return;
    this.timer = setTimeout(() => {
      void this.tick()
        .catch((err) => {
          logger.error("Task scheduler tick failed", err, {
            subsystem: "tasks",
          });
        })
        .finally(() => {
          this.scheduleNextTick();
        });
    }, this.pollIntervalMs);
  }

  /**
   * Executes one non-overlapping scheduler check. Exposed for deterministic tests.
   */
  async tick(nowMs: number = Date.now()): Promise<boolean> {
    if (!this.running || this.tickInFlight) {
      return false;
    }

    if (this.coordinator.isBusy) {
      return false;
    }

    const output = this.getOutput();
    if (!output) {
      return false;
    }

    this.tickInFlight = true;
    try {
      const dueTasks = this.store
        .list()
        .filter((task) => {
          if (!task.enabled) return false;
          const retryAt = this.retryNotBefore.get(task.id) ?? 0;
          if (nowMs < retryAt) return false;
          return parseStrictUtcIso(task.time_utc) <= nowMs;
        })
        .sort(
          (a, b) =>
            parseStrictUtcIso(a.time_utc) - parseStrictUtcIso(b.time_utc),
        );

      const nextTask = dueTasks[0];
      if (!nextTask) {
        return false;
      }

      await this.executeTask(nextTask, output);
      return true;
    } finally {
      this.tickInFlight = false;
    }
  }

  private async executeTask(
    task: TaskRecord,
    output: TurnOutput,
  ): Promise<void> {
    logger.info("Dispatching scheduled task", {
      subsystem: "tasks",
      taskId: task.id,
      once: task.once,
      scheduledUtc: task.time_utc,
    });

    const prompt = formatScheduledTaskPrompt(task);
    try {
      const result = await this.coordinator.runTurn(
        prompt,
        { output },
        "scheduled_task",
        "task",
      );

      if (result.finishReason === "completed") {
        this.retryNotBefore.delete(task.id);
        await this.recordCompletedOccurrence(task, Date.now());
        logger.info(`Scheduled task finished (${result.finishReason})`, {
          subsystem: "tasks",
          taskId: task.id,
        });
      } else if (incompleteLimitReasons.has(result.finishReason)) {
        this.retryNotBefore.delete(task.id);
        const reasonMsg = `Task stopped before completion (${result.finishReason}).`;
        if (task.once && !task.cron) {
          await this.store
            .update({
              id: task.id,
              enabled: false,
              last_run_utc: new Date().toISOString(),
              last_error: reasonMsg,
            })
            .catch(() => {});
        } else {
          await this.recordCompletedOccurrence(task, Date.now());
          await this.recordTaskError(task.id, reasonMsg);
        }
        logger.warn(
          `Scheduled task ended incomplete (${result.finishReason})`,
          { subsystem: "tasks", taskId: task.id },
        );
      } else {
        await this.recordTaskError(
          task.id,
          `Turn finished with ${result.finishReason}`,
        );
        this.applyBackoff(task.id);
        logger.warn(
          `Scheduled task did not reach terminal outcome (${result.finishReason}); retained for retry`,
          { subsystem: "tasks", taskId: task.id },
        );
      }
    } catch (err) {
      await this.recordTaskError(
        task.id,
        err instanceof Error ? err.message : String(err),
      );
      this.applyBackoff(task.id);
      logger.error("Scheduled task execution error; retained for retry", err, {
        subsystem: "tasks",
        taskId: task.id,
      });
    }
  }

  private async recordTaskError(
    taskId: string,
    message: string,
  ): Promise<void> {
    const trimmed = message.trim().slice(0, 500) || "Unknown task error";
    await this.store
      .update({ id: taskId, last_error: trimmed })
      .catch(() => {});
  }

  private async recordCompletedOccurrence(
    task: TaskRecord,
    completionMs: number,
  ): Promise<void> {
    if (task.once && !task.cron) {
      await this.store.delete(task.id).catch((err) => {
        logger.error("Failed to remove completed one-time task", err, {
          subsystem: "tasks",
          taskId: task.id,
        });
      });
      return;
    }

    const nextUtc = task.cron
      ? computeNextCronUtc(task.cron, task.time_zone ?? "UTC", completionMs)
      : computeNextRecurringUtc(
          task.time_utc,
          completionMs,
          this.minimumIntervalMinutes,
        );
    await this.store
      .update({
        id: task.id,
        time_utc: nextUtc,
        last_run_utc: new Date(completionMs).toISOString(),
        run_count: (task.run_count ?? 0) + 1,
        last_error: null,
        minimumIntervalMinutes: this.minimumIntervalMinutes,
      })
      .catch((err) => {
        logger.error("Failed to update next recurring task time", err, {
          subsystem: "tasks",
          taskId: task.id,
        });
      });
  }

  private applyBackoff(taskId: string): void {
    const backoffMs = Math.min(
      300_000,
      Math.max(this.pollIntervalMs * 2, 30_000),
    );
    this.retryNotBefore.set(taskId, Date.now() + backoffMs);
  }
}

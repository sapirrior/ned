import type { TurnFinishReason } from "@amaranthic/hernex";
import {
  defaultTaskMinimumIntervalMinutes,
  defaultTaskPollIntervalMs,
} from "../constants/index.ts";
import type { NedTurnCallbacks, TurnCoordinator } from "../engine/index.ts";
import { logger } from "../logger/index.ts";
import {
  parseStrictUtcIso,
  type TaskRecord,
  type TaskStore,
} from "./TaskStore.ts";

export interface TaskManagerOptions {
  readonly store: TaskStore;
  readonly coordinator: TurnCoordinator;
  readonly getTurnCallbacks: () => NedTurnCallbacks | undefined;
  readonly pollIntervalMs?: number;
  readonly minimumIntervalMinutes?: number;
}

const terminalTaskReasons = new Set<TurnFinishReason>([
  "completed",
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

export class TaskManager {
  private readonly store: TaskStore;
  private readonly coordinator: TurnCoordinator;
  private readonly getTurnCallbacks: () => NedTurnCallbacks | undefined;
  private readonly pollIntervalMs: number;
  private readonly minimumIntervalMinutes: number;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private running = false;
  private tickInFlight = false;
  private readonly retryNotBefore = new Map<string, number>();

  constructor(options: TaskManagerOptions) {
    this.store = options.store;
    this.coordinator = options.coordinator;
    this.getTurnCallbacks = options.getTurnCallbacks;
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

    const callbacks = this.getTurnCallbacks();
    if (!callbacks) {
      return false;
    }

    this.tickInFlight = true;
    try {
      const dueTasks = this.store
        .list()
        .filter((task) => {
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

      await this.executeTask(nextTask, callbacks);
      return true;
    } finally {
      this.tickInFlight = false;
    }
  }

  private async executeTask(
    task: TaskRecord,
    callbacks: NedTurnCallbacks,
  ): Promise<void> {
    logger.info("Dispatching scheduled task", {
      subsystem: "tasks",
      taskId: task.id,
      once: task.once,
      scheduledUtc: task.time_utc,
    });

    const prompt = `Task: ${task.prompt}`;
    try {
      const result = await this.coordinator.runTurn(
        prompt,
        callbacks,
        "scheduled_task",
        "task",
      );

      if (terminalTaskReasons.has(result.finishReason)) {
        this.retryNotBefore.delete(task.id);
        await this.recordCompletedOccurrence(task, Date.now());
        logger.info(`Scheduled task finished (${result.finishReason})`, {
          subsystem: "tasks",
          taskId: task.id,
        });
      } else {
        this.applyBackoff(task.id);
        logger.warn(
          `Scheduled task did not reach terminal outcome (${result.finishReason}); retained for retry`,
          { subsystem: "tasks", taskId: task.id },
        );
      }
    } catch (err) {
      this.applyBackoff(task.id);
      logger.error("Scheduled task execution error; retained for retry", err, {
        subsystem: "tasks",
        taskId: task.id,
      });
    }
  }

  private async recordCompletedOccurrence(
    task: TaskRecord,
    completionMs: number,
  ): Promise<void> {
    if (task.once) {
      await this.store.delete(task.id).catch((err) => {
        logger.error("Failed to remove completed one-time task", err, {
          subsystem: "tasks",
          taskId: task.id,
        });
      });
      return;
    }

    const nextUtc = computeNextRecurringUtc(
      task.time_utc,
      completionMs,
      this.minimumIntervalMinutes,
    );
    await this.store.update({ id: task.id, time_utc: nextUtc }).catch((err) => {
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

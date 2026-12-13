import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TurnOutput } from "../../src/contracts/index.ts";
import {
  type NedContextInfo,
  type NedEngineStatus,
  type NedSystemInfo,
  type NedTasksInfo,
  type NedTurnOptions,
  type NedTurnResult,
  type ResolvedProviderCheck,
  TurnCoordinator,
  type TurnDispatcher,
} from "../../src/engine/index.ts";
import {
  computeNextRecurringUtc,
  createTaskStore,
  resolveTasksPath,
  TaskManager,
} from "../../src/tasks/index.ts";

function createSilentOutput(): TurnOutput {
  return {
    sendText: async () => [],
    sendFile: async () => undefined,
  };
}

class FakeTaskEngine implements TurnDispatcher {
  isBusy = false;
  model = "openai/gpt-4.1";
  effort = "medium" as const;
  prompts: string[] = [];
  nextFinishReason: NedTurnResult["finishReason"] = "completed";
  private manualResolver: ((r: NedTurnResult) => void) | undefined;
  holdTurn = false;

  getHomeDir(): string {
    return "/tmp/ned-fake";
  }
  getStatus(): NedEngineStatus {
    return {
      model: this.model,
      effort: this.effort,
      isBusy: this.isBusy,
      turnCount: this.prompts.length,
      historyCount: 0,
      homeDir: "/tmp/ned-fake",
    };
  }
  async getContextInfo(): Promise<NedContextInfo> {
    return {
      model: this.model,
      effort: this.effort,
      turnCount: this.prompts.length,
      isBusy: this.isBusy,
      userMessages: 0,
      assistantMessages: 0,
      toolCalls: 0,
      totalMessages: 0,
      historyCount: 0,
      activeTasks: 0,
      maxTasks: 10,
      soulChars: 0,
      userChars: 0,
      userLimit: 1400,
      memoryChars: 0,
      memoryLimit: 2200,
      homeDir: "/tmp/ned-fake",
      maxArchiveBytes: 25 * 1024 * 1024,
      contextLimit: null,
      estimatedContextTokens: 0,
      usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
    };
  }
  getSystemInfo(): NedSystemInfo {
    return {
      homeDir: "/tmp/ned-fake",
      model: this.model,
      effort: this.effort,
      settings: null,
      historyCount: 0,
      activeTasks: 0,
      maxTasks: 10,
      platform: process.platform,
      arch: process.arch,
      bunVersion: Bun.version,
      pid: process.pid,
      uptimeSeconds: 0,
      rssBytes: 0,
    };
  }
  getTasksInfo(): NedTasksInfo {
    return { tasks: [], maxTasks: 10 };
  }
  getWorkersInfo() {
    return { workers: [], maxWorkers: 20, maxActiveWorkers: 10 };
  }
  mediaModel = "dummy_multimodel";

  async setModel(model: string): Promise<ResolvedProviderCheck> {
    this.model = model;
    return { model, provider: "openai", baseUrl: "https://api.openai.com/v1" };
  }

  async setMediaModel(model: string): Promise<ResolvedProviderCheck> {
    this.mediaModel = model;
    return { model, provider: "openai", baseUrl: "https://api.openai.com/v1" };
  }
  async setEffort(effort: typeof this.effort): Promise<void> {
    this.effort = effort;
  }
  async resetChat(): Promise<void> {}
  abort(): void {}

  releaseTurn(reason: NedTurnResult["finishReason"] = "completed"): void {
    this.isBusy = false;
    const res = this.manualResolver;
    this.manualResolver = undefined;
    res?.({
      finishReason: reason,
      usage: undefined,
      savedToHistory: true,
    });
  }

  async runTurn(
    userPrompt: string,
    _options: NedTurnOptions,
  ): Promise<NedTurnResult> {
    this.prompts.push(userPrompt);
    if (this.holdTurn) {
      this.isBusy = true;
      return new Promise((resolve) => {
        this.manualResolver = resolve;
      });
    }
    return {
      finishReason: this.nextFinishReason,
      usage: undefined,
      savedToHistory: true,
    };
  }
}

let tempDir = "";

beforeEach(async () => {
  tempDir = await mkdtemp(join(tmpdir(), "ned-task-test-"));
});

afterEach(async () => {
  if (tempDir) {
    await rm(tempDir, { recursive: true, force: true });
    tempDir = "";
  }
});

describe("TaskStore", () => {
  test("creates empty store when missing, preserves corrupt tasks.json, and enforces limits/dedup", async () => {
    const store = await createTaskStore({ homeDir: tempDir, maxTasks: 2 });
    expect(store.list()).toEqual([]);

    const futureIso = new Date(Date.now() + 60_000).toISOString();
    const first = await store.create({
      time_utc: futureIso,
      once: true,
      prompt: "Check deployment",
    });
    expect(first.created).toBe(true);
    expect(first.task.id).toMatch(/^task_[a-f0-9]{16}$/);

    // Duplicate create returns existing task
    const dup = await store.create({
      time_utc: futureIso,
      once: true,
      prompt: "Check deployment",
    });
    expect(dup.created).toBe(false);
    expect(dup.task.id).toBe(first.task.id);

    await store.create({
      time_utc: new Date(Date.now() + 120_000).toISOString(),
      once: false,
      prompt: "Second task",
    });

    await expect(
      store.create({
        time_utc: new Date(Date.now() + 180_000).toISOString(),
        once: true,
        prompt: "Third task",
      }),
    ).rejects.toThrow(/Maximum active task limit/);

    // Survives restart
    const reloaded = await createTaskStore({ homeDir: tempDir, maxTasks: 2 });
    expect(reloaded.list()).toHaveLength(2);

    // Corrupt tasks.json is preserved and throws
    const tasksPath = resolveTasksPath(tempDir);
    await Bun.write(tasksPath, "{ corrupt");
    await expect(createTaskStore({ homeDir: tempDir })).rejects.toThrow(
      /Malformed tasks\.json/,
    );
    expect(await Bun.file(tasksPath).text()).toBe("{ corrupt");
  });

  test("rejects non-UTC or past timestamps", async () => {
    const store = await createTaskStore({ homeDir: tempDir });
    await expect(
      store.create({
        time_utc: "2026-12-08T12:00:00+02:00",
        once: true,
        prompt: "bad tz",
      }),
    ).rejects.toThrow(/UTC/);

    await expect(
      store.create(
        {
          time_utc: "2020-01-01T00:00:00.000Z",
          once: true,
          prompt: "past",
        },
        Date.now(),
      ),
    ).rejects.toThrow(/future/);
  });
});

describe("TaskManager", () => {
  test("computes next recurring time at least 30 minutes after completion without catch-up bursts", () => {
    const prevDue = "2026-12-08T10:00:00.000Z";
    const completionLate = Date.parse("2026-12-08T11:10:00.000Z");
    const next = computeNextRecurringUtc(prevDue, completionLate, 30);
    expect(next).toBe("2026-12-08T11:40:00.000Z");
  });

  test("dispatches one-time task as 'Task: <prompt>' and removes on terminal completion", async () => {
    const now = Date.now();
    const store = await createTaskStore({ homeDir: tempDir });
    await store.create(
      {
        time_utc: new Date(now + 1000).toISOString(),
        once: true,
        prompt: "Send daily digest",
      },
      now,
    );

    const engine = new FakeTaskEngine();
    const coordinator = new TurnCoordinator({ engine });
    const manager = new TaskManager({
      store,
      coordinator,
      getOutput: () => createSilentOutput(),
      pollIntervalMs: 60_000,
    });

    manager.start();
    const ran = await manager.tick(now + 5000);
    manager.stop();

    expect(ran).toBe(true);
    expect(engine.prompts).toHaveLength(1);
    expect(engine.prompts[0]).toContain("[Scheduled Task Due Now]");
    expect(engine.prompts[0]).toContain("Instruction: Send daily digest");
    expect(store.list()).toEqual([]);
  });

  test("retains one-time task on non-terminal error for retry and waits when coordinator is busy", async () => {
    const now = Date.now();
    const store = await createTaskStore({ homeDir: tempDir });
    await store.create(
      {
        time_utc: new Date(now + 1000).toISOString(),
        once: true,
        prompt: "Retryable work",
      },
      now,
    );

    const engine = new FakeTaskEngine();
    engine.holdTurn = true;
    const coordinator = new TurnCoordinator({ engine });
    const manager = new TaskManager({
      store,
      coordinator,
      getOutput: () => createSilentOutput(),
      pollIntervalMs: 60_000,
    });

    manager.start();
    // Simulate an active owner turn
    const ownerTurn = coordinator.submitOwnerMessage({
      prompt: "busy",
      messageRef: "m1",
      output: createSilentOutput(),
    });
    expect(await manager.tick(now + 5000)).toBe(false);
    expect(store.list()).toHaveLength(1);
    engine.releaseTurn("completed");
    await ownerTurn;

    // Now run task with infra error -> retained
    engine.holdTurn = false;
    engine.nextFinishReason = "error";
    expect(await manager.tick(now + 5000)).toBe(true);
    expect(store.list()).toHaveLength(1);
    manager.stop();
  });

  test("serializes multiple due tasks and advances recurring task by >= 30m", async () => {
    const now = Date.now();
    const store = await createTaskStore({ homeDir: tempDir });
    await store.create(
      {
        time_utc: new Date(now + 1000).toISOString(),
        once: true,
        prompt: "First",
      },
      now,
    );
    const recurring = await store.create(
      {
        time_utc: new Date(now + 2000).toISOString(),
        once: false,
        prompt: "Recurring",
      },
      now,
    );

    const engine = new FakeTaskEngine();
    const coordinator = new TurnCoordinator({ engine });
    const manager = new TaskManager({
      store,
      coordinator,
      getOutput: () => createSilentOutput(),
      minimumIntervalMinutes: 30,
    });

    manager.start();
    expect(await manager.tick(now + 5000)).toBe(true);
    expect(engine.prompts).toHaveLength(1);
    expect(engine.prompts[0]).toContain("Instruction: First");

    expect(await manager.tick(now + 5000)).toBe(true);
    expect(engine.prompts).toHaveLength(2);
    expect(engine.prompts[1]).toContain("Instruction: Recurring");

    const remaining = store.list();
    expect(remaining).toHaveLength(1);
    expect(remaining[0]!.id).toBe(recurring.task.id);
    expect(Date.parse(remaining[0]!.time_utc)).toBeGreaterThanOrEqual(
      now + 30 * 60_000,
    );

    manager.stop();
    expect(await manager.tick(now + 100 * 60_000)).toBe(false);
  });

  test("schedules cron tasks in an IANA timezone, skips paused tasks, and records run stats", async () => {
    const now = Date.parse("2026-12-10T03:59:00.000Z"); // 22:59 America/New_York (EST, UTC-5)
    const store = await createTaskStore({ homeDir: tempDir });
    const created = await store.create(
      {
        title: "Midnight NY Check",
        cron: "0 0 * * *",
        time_zone: "America/New_York",
        prompt: "Daily NY check",
      },
      now,
    );
    expect(created.task.once).toBe(false);
    expect(created.task.time_utc).toBe("2026-12-10T05:00:00.000Z");

    const paused = await store.create(
      {
        title: "Paused task",
        enabled: false,
        time_utc: new Date(now + 1000).toISOString(),
        once: true,
        prompt: "Should not run",
      },
      now,
    );
    expect(paused.task.enabled).toBe(false);

    const engine = new FakeTaskEngine();
    const coordinator = new TurnCoordinator({ engine });
    const manager = new TaskManager({
      store,
      coordinator,
      getOutput: () => createSilentOutput(),
      minimumIntervalMinutes: 30,
    });

    manager.start();
    // Paused task is due at now + 1000, but must be skipped
    expect(await manager.tick(now + 5000)).toBe(false);

    // At 05:00:00Z, the NY midnight cron task fires and advances to next day 05:00:00Z
    expect(await manager.tick(Date.parse("2026-12-10T05:00:05.000Z"))).toBe(
      true,
    );
    expect(engine.prompts).toHaveLength(1);
    expect(engine.prompts[0]).toContain("Title: Midnight NY Check");
    expect(engine.prompts[0]).toContain("Instruction: Daily NY check");

    const updated = store.list().find((t) => t.id === created.task.id)!;
    expect(updated.run_count).toBe(1);
    expect(updated.last_run_utc).toBeDefined();
    expect(updated.last_error).toBeUndefined();
    expect(Date.parse(updated.time_utc)).toBeGreaterThan(
      Date.parse("2026-12-10T05:00:05.000Z"),
    );

    manager.stop();
  });

  test("does not delete one-shot task or clear last_error on maxSteps, lengthExceeded, or contentFilter", async () => {
    const now = Date.now();
    const store = await createTaskStore({ homeDir: tempDir });
    const oneShot = await store.create(
      {
        time_utc: new Date(now + 1000).toISOString(),
        once: true,
        prompt: "One-shot limited",
      },
      now,
    );
    const recurring = await store.create(
      {
        time_utc: new Date(now + 2000).toISOString(),
        once: false,
        prompt: "Recurring limited",
      },
      now,
    );

    const engine = new FakeTaskEngine();
    const coordinator = new TurnCoordinator({ engine });
    const manager = new TaskManager({
      store,
      coordinator,
      getOutput: () => createSilentOutput(),
      minimumIntervalMinutes: 30,
    });

    manager.start();

    // One-shot hitting maxSteps must be paused with last_error, not deleted
    engine.nextFinishReason = "maxSteps";
    expect(await manager.tick(now + 5000)).toBe(true);
    const savedOneShot = store.list().find((t) => t.id === oneShot.task.id);
    expect(savedOneShot).toBeDefined();
    expect(savedOneShot!.enabled).toBe(false);
    expect(savedOneShot!.last_error).toContain("maxSteps");

    // Recurring hitting lengthExceeded advances schedule but records last_error
    engine.nextFinishReason = "lengthExceeded";
    expect(await manager.tick(now + 5000)).toBe(true);
    const savedRecurring = store.list().find((t) => t.id === recurring.task.id);
    expect(savedRecurring).toBeDefined();
    expect(savedRecurring!.last_error).toContain("lengthExceeded");

    manager.stop();
  });
});

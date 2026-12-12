import { FileThreadStore } from "@amaranthic/hernex";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { WorkerReportSink } from "../../src/contracts/index.ts";
import { createWorkerToolRegistry } from "../../src/engine/index.ts";
import {
  createWorkerStore,
  type OrchestratorPhase,
  resolveWorkerThreadHomeDir,
  WorkerManager,
} from "../../src/workers/index.ts";
import { WorkspaceService } from "../../src/workspace/index.ts";

let tempDir = "";
let server: ReturnType<typeof Bun.serve> | undefined;

function createChatCompletionSse(
  text: string,
  promptTokens = 100,
  completionTokens = 25,
): Response {
  const id = `chatcmpl-${crypto.randomUUID().slice(0, 8)}`;
  const created = Math.floor(Date.now() / 1000);
  const chunks = [
    `data: ${JSON.stringify({
      id,
      object: "chat.completion.chunk",
      created,
      model: "local-test",
      choices: [
        {
          index: 0,
          delta: { role: "assistant", content: text },
          finish_reason: null,
        },
      ],
    })}\n\n`,
    `data: ${JSON.stringify({
      id,
      object: "chat.completion.chunk",
      created,
      model: "local-test",
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      usage: {
        prompt_tokens: promptTokens,
        completion_tokens: completionTokens,
        total_tokens: promptTokens + completionTokens,
      },
    })}\n\n`,
    "data: [DONE]\n\n",
  ];
  return new Response(chunks.join(""), {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

beforeEach(async () => {
  tempDir = await mkdtemp(join(tmpdir(), "ned-worker-mgr-"));
});

afterEach(async () => {
  server?.stop(true);
  server = undefined;
  await rm(tempDir, { recursive: true, force: true });
});

describe("WorkerManager & createWorkerToolRegistry", () => {
  test("createWorkerToolRegistry grants execution tools + worker_report and excludes memory/worker/task/artifact", () => {
    const workspace = new WorkspaceService({ homeDir: tempDir });
    const sink: WorkerReportSink = {
      ask: async () => {},
      update: async () => {},
    };
    const registry = createWorkerToolRegistry({
      workspaceService: workspace,
      reportSink: sink,
    });

    const names = registry.list().map((t) => t.name);
    expect(names).toContain("webSearch");
    expect(names).toContain("webFetch");
    expect(names).toContain("time");
    expect(names).toContain("workspace");
    expect(names).toContain("worker_report");

    expect(names).not.toContain("memory");
    expect(names).not.toContain("worker");
    expect(names).not.toContain("task");
    expect(names).not.toContain("artifact");
    expect(names).not.toContain("mcp");
    expect(names).not.toContain("browser");
  });

  test("spawns in background, persists thread on disk, delivers when idle, supports wakeup message and clean delete", async () => {
    let callCount = 0;
    server = Bun.serve({
      port: 0,
      async fetch() {
        callCount++;
        return createChatCompletionSse(`Worker result #${callCount}`);
      },
    });

    const store = await createWorkerStore({ homeDir: tempDir });
    const workspace = new WorkspaceService({ homeDir: tempDir });
    await workspace.ensureInitialized();

    const wakePrompts: string[] = [];
    let phase: OrchestratorPhase = "idle";
    const idleListeners = new Set<() => void>();

    const manager = new WorkerManager({
      homeDir: tempDir,
      store,
      resolveProvider: () => ({
        modelId: "compatible/local-test",
        apiKey: "sk-test",
        baseUrl: `http://127.0.0.1:${server!.port}/v1`,
        reasoning: "none",
      }),
      createWorkerTools: (sink) =>
        createWorkerToolRegistry({
          workspaceService: workspace,
          reportSink: sink,
        }),
    });

    manager.bindOrchestrator({
      getPhase: () => phase,
      hasActiveOutput: () => true,
      submitBackgroundContext: () => false,
      runWorkerWakeTurn: async (prompt) => {
        wakePrompts.push(prompt);
      },
      onIdle: (listener) => {
        idleListeners.add(listener);
        return () => idleListeners.delete(listener);
      },
    });

    await manager.start();

    const spawned = await manager.spawn({
      title: "Check docs",
      prompt: "Read and summarize.",
    });
    expect(spawned.status).toBe("running");

    // Wait for background run to finish and wake turn to deliver.
    const deadline = Date.now() + 5000;
    while (wakePrompts.length < 1 && Date.now() < deadline) {
      await Bun.sleep(20);
    }

    expect(wakePrompts).toHaveLength(1);
    expect(wakePrompts[0]).toContain("[Background Worker Event]");
    expect(wakePrompts[0]).toContain(`id="${spawned.id}"`);
    expect(wakePrompts[0]).toContain('status="completed"');
    expect(wakePrompts[0]).toContain("Worker result #1");
    expect(manager.activeCount).toBe(0);

    const threadDir = join(
      resolveWorkerThreadHomeDir(tempDir),
      "threads",
      spawned.thread_id,
    );
    expect(existsSync(threadDir)).toBe(true);

    const statusInfo = await manager.getStatus(spawned.id);
    expect(statusInfo?.worker.status).toBe("completed");
    expect(statusInfo?.worker.turn_count).toBe(1);
    expect(statusInfo?.latestMessage).toBe("Worker result #1");

    // Wake/resume existing worker for a follow-up turn.
    const resumed = await manager.sendMessage({
      id: spawned.id,
      prompt: "Follow up on step 2.",
    });
    expect(resumed.ok).toBe(true);
    expect(resumed.action).toBe("resumed");

    while (wakePrompts.length < 2 && Date.now() < deadline) {
      await Bun.sleep(20);
    }
    expect(wakePrompts).toHaveLength(2);
    expect(wakePrompts[1]).toContain("Worker result #2");
    expect(manager.getStatus(spawned.id)).resolves.toMatchObject({
      worker: { turn_count: 2, status: "completed" },
    });

    // Clean delete removes both workers.json record and worker-threads/<id>/.
    const deleted = await manager.delete(spawned.id);
    expect(deleted.ok).toBe(true);
    expect(store.list()).toHaveLength(0);
    expect(existsSync(threadDir)).toBe(false);
  });

  test("queues events while streaming and flushes onIdle, and injects via tool_executing", async () => {
    server = Bun.serve({
      port: 0,
      async fetch() {
        return createChatCompletionSse("Background finished.");
      },
    });

    const store = await createWorkerStore({ homeDir: tempDir });
    const workspace = new WorkspaceService({ homeDir: tempDir });
    await workspace.ensureInitialized();

    let phase: OrchestratorPhase = "model_streaming_or_thinking";
    const idleListeners = new Set<() => void>();
    const injected: string[] = [];
    const wakePrompts: string[] = [];

    const manager = new WorkerManager({
      homeDir: tempDir,
      store,
      resolveProvider: () => ({
        modelId: "compatible/local-test",
        apiKey: "sk-test",
        baseUrl: `http://127.0.0.1:${server!.port}/v1`,
        reasoning: "none",
      }),
      createWorkerTools: (sink) =>
        createWorkerToolRegistry({
          workspaceService: workspace,
          reportSink: sink,
        }),
    });

    manager.bindOrchestrator({
      getPhase: () => phase,
      hasActiveOutput: () => true,
      submitBackgroundContext: (input) => {
        injected.push(input.text);
        return true;
      },
      runWorkerWakeTurn: async (prompt) => {
        wakePrompts.push(prompt);
      },
      onIdle: (listener) => {
        idleListeners.add(listener);
        return () => idleListeners.delete(listener);
      },
    });

    await manager.start();

    const w1 = await manager.spawn({ title: "Job 1", prompt: "Do job 1." });
    const deadline = Date.now() + 5000;
    while (store.get(w1.id)?.status === "running" && Date.now() < deadline) {
      await Bun.sleep(20);
    }

    // While streaming, event must wait instead of dropping or colliding.
    expect(wakePrompts).toHaveLength(0);
    expect(injected).toHaveLength(0);

    // Transition to idle and notify onIdle -> queued event flushes.
    phase = "idle";
    for (const listener of idleListeners) listener();
    while (wakePrompts.length < 1 && Date.now() < deadline) {
      await Bun.sleep(20);
    }
    expect(wakePrompts).toHaveLength(1);

    // Now test tool_executing injection path.
    phase = "tool_executing";
    const w2 = await manager.spawn({ title: "Job 2", prompt: "Do job 2." });
    while (injected.length < 1 && Date.now() < deadline) {
      await Bun.sleep(20);
    }
    expect(injected).toHaveLength(1);
    expect(injected[0]).toContain(`<worker_event id="${w2.id}"`);
  });

  test("enforces maxActiveWorkers and single-resume across concurrent spawn and sendMessage calls", async () => {
    server = Bun.serve({
      port: 0,
      async fetch() {
        return createChatCompletionSse("Done.");
      },
    });

    const store = await createWorkerStore({ homeDir: tempDir });
    const workspace = new WorkspaceService({ homeDir: tempDir });
    await workspace.ensureInitialized();

    const realThreads = new FileThreadStore({
      home: resolveWorkerThreadHomeDir(tempDir),
    });
    let releaseGetThread!: () => void;
    const getThreadGate = new Promise<void>((resolve) => {
      releaseGetThread = resolve;
    });
    const gatedThreads = new Proxy(realThreads, {
      get(target, prop, receiver) {
        if (prop === "getThread") {
          return async (id: string) => {
            await getThreadGate;
            return target.getThread(id);
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });

    const manager = new WorkerManager({
      homeDir: tempDir,
      store,
      threadStore: gatedThreads,
      maxActiveWorkers: 2,
      resolveProvider: () => ({
        modelId: "compatible/local-test",
        apiKey: "sk-test",
        baseUrl: `http://127.0.0.1:${server!.port}/v1`,
        reasoning: "low",
      }),
      createWorkerTools: (sink: WorkerReportSink) =>
        createWorkerToolRegistry({
          homeDir: tempDir,
          workspaceService: workspace,
          reportSink: sink,
        }),
    });

    const settled = await Promise.allSettled([
      manager.spawn({ title: "W1", prompt: "P1" }),
      manager.spawn({ title: "W2", prompt: "P2" }),
      manager.spawn({ title: "W3", prompt: "P3" }),
      manager.spawn({ title: "W4", prompt: "P4" }),
    ]);

    expect(settled.filter((r) => r.status === "fulfilled")).toHaveLength(2);
    expect(settled.filter((r) => r.status === "rejected")).toHaveLength(2);
    expect(store.list()).toHaveLength(2);

    releaseGetThread();
    const deadline = Date.now() + 5000;
    while (
      store.list().some((w) => w.status === "running") &&
      Date.now() < deadline
    ) {
      await Bun.sleep(20);
    }

    // Concurrent sendMessage on same idle worker: only one resumes
    const targetId = store.list()[0]!.id;
    const [r1, r2] = await Promise.all([
      manager.sendMessage({ id: targetId, prompt: "Again 1" }),
      manager.sendMessage({ id: targetId, prompt: "Again 2" }),
    ]);
    expect([r1.ok, r2.ok].filter(Boolean)).toHaveLength(1);
    await manager.stopAll();
  });

  test("marks worker failed on setup error and refuses delete while initializing until stopped", async () => {
    server = Bun.serve({
      port: 0,
      async fetch() {
        return createChatCompletionSse("Never reached.");
      },
    });

    const store = await createWorkerStore({ homeDir: tempDir });
    const workspace = new WorkspaceService({ homeDir: tempDir });
    await workspace.ensureInitialized();

    const realThreads = new FileThreadStore({
      home: resolveWorkerThreadHomeDir(tempDir),
    });
    let mode: "throw" | "block" = "throw";
    let releaseBlocked!: () => void;
    const blockedPromise = new Promise<void>((resolve) => {
      releaseBlocked = resolve;
    });

    const faultThreads = new Proxy(realThreads, {
      get(target, prop, receiver) {
        if (prop === "getThread") {
          return async (id: string) => {
            if (mode === "throw") {
              throw new Error("Simulated thread store outage");
            }
            await blockedPromise;
            return target.getThread(id);
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });

    const manager = new WorkerManager({
      homeDir: tempDir,
      store,
      threadStore: faultThreads,
      maxActiveWorkers: 2,
      resolveProvider: () => ({
        modelId: "compatible/local-test",
        apiKey: "sk-test",
        baseUrl: `http://127.0.0.1:${server!.port}/v1`,
        reasoning: "low",
      }),
      createWorkerTools: (sink: WorkerReportSink) =>
        createWorkerToolRegistry({
          homeDir: tempDir,
          workspaceService: workspace,
          reportSink: sink,
        }),
    });

    // F-07: setup failure transitions worker to failed and makes it deletable
    const failedWorker = await manager.spawn({
      title: "Setup Fail",
      prompt: "Fail during setup",
    });
    const deadline = Date.now() + 5000;
    while (
      store.get(failedWorker.id)?.status === "running" &&
      Date.now() < deadline
    ) {
      await Bun.sleep(15);
    }
    const failedRecord = store.get(failedWorker.id);
    expect(failedRecord?.status).toBe("failed");
    expect(failedRecord?.last_error).toContain("Simulated thread store outage");
    expect((await manager.delete(failedWorker.id)).ok).toBe(true);

    // F-08: delete is refused while worker is initializing until stopped and settled
    mode = "block";
    const blockedWorker = await manager.spawn({
      title: "Blocked Init",
      prompt: "Wait in setup",
    });
    const deleteWhileInit = await manager.delete(blockedWorker.id);
    expect(deleteWhileInit.ok).toBe(false);
    expect(deleteWhileInit.error).toContain("Stop it first");

    const stopPromise = manager.stop(blockedWorker.id);
    releaseBlocked();
    await stopPromise;

    expect(store.get(blockedWorker.id)?.status).toBe("stopped");
    expect((await manager.delete(blockedWorker.id)).ok).toBe(true);
  });

  test("stopAll returns false when timeout expires before settlement and true once settled", async () => {
    const store = await createWorkerStore({ homeDir: tempDir });
    const workspace = new WorkspaceService({ homeDir: tempDir });
    await workspace.ensureInitialized();

    const realThreads = new FileThreadStore({
      home: resolveWorkerThreadHomeDir(tempDir),
    });
    let releaseGetThread!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseGetThread = resolve;
    });
    const gatedThreads = new Proxy(realThreads, {
      get(target, prop, receiver) {
        if (prop === "getThread") {
          return async (id: string) => {
            await gate;
            return target.getThread(id);
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });

    const manager = new WorkerManager({
      homeDir: tempDir,
      store,
      threadStore: gatedThreads,
      maxActiveWorkers: 2,
      resolveProvider: () => ({
        modelId: "compatible/local-test",
        apiKey: "sk-test",
        baseUrl: "http://127.0.0.1:1/v1",
        reasoning: "low",
      }),
      createWorkerTools: (sink: WorkerReportSink) =>
        createWorkerToolRegistry({
          homeDir: tempDir,
          workspaceService: workspace,
          reportSink: sink,
        }),
    });

    await manager.spawn({ title: "Slow Worker", prompt: "Wait" });
    expect(await manager.stopAll("Shutdown", 25)).toBe(false);

    releaseGetThread();
    expect(await manager.stopAll("Shutdown", 0)).toBe(true);
  });

  test("marks worker failed rather than completed when model turn ends with maxSteps", async () => {
    server = Bun.serve({
      port: 0,
      async fetch() {
        const id = "chatcmpl-steps";
        const created = Math.floor(Date.now() / 1000);
        const chunks = [
          {
            id,
            object: "chat.completion.chunk",
            created,
            model: "local-test",
            choices: [
              {
                index: 0,
                delta: {
                  role: "assistant",
                  tool_calls: [
                    {
                      index: 0,
                      id: "call_1",
                      type: "function",
                      function: { name: "time", arguments: "{}" },
                    },
                  ],
                },
                finish_reason: null,
              },
            ],
          },
          {
            id,
            object: "chat.completion.chunk",
            created,
            model: "local-test",
            choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
          },
        ];
        return new Response(
          `${chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("")}data: [DONE]\n\n`,
          { headers: { "content-type": "text/event-stream" } },
        );
      },
    });

    const store = await createWorkerStore({ homeDir: tempDir });
    const workspace = new WorkspaceService({ homeDir: tempDir });
    await workspace.ensureInitialized();

    const manager = new WorkerManager({
      homeDir: tempDir,
      store,
      resolveProvider: () => ({
        modelId: "compatible/local-test",
        apiKey: "sk-test",
        baseUrl: `http://127.0.0.1:${server!.port}/v1`,
        reasoning: "low",
      }),
      createWorkerTools: (sink: WorkerReportSink) =>
        createWorkerToolRegistry({
          homeDir: tempDir,
          workspaceService: workspace,
          reportSink: sink,
        }),
    });

    const worker = await manager.spawn({
      title: "Step-limited Worker",
      prompt: "Check time repeatedly",
      maxSteps: 1,
    });
    const deadline = Date.now() + 5000;
    while (
      store.get(worker.id)?.status === "running" &&
      Date.now() < deadline
    ) {
      await Bun.sleep(15);
    }

    const record = store.get(worker.id);
    expect(record?.status).toBe("failed");
    expect(record?.last_error).toContain("maxSteps");
  });
});

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseCommandText, runCommand } from "../../src/commands/index.ts";
import type { TurnOutput } from "../../src/contracts/index.ts";
import {
  createNedEngine,
  type NedContextInfo,
  type NedEngineStatus,
  type NedSystemInfo,
  type NedTasksInfo,
  type NedTurnOptions,
  type NedTurnResult,
  PendingContextInbox,
  type ResolvedProviderCheck,
  truncateUtf16Safe,
  TurnCoordinator,
  type TurnDispatcher,
  wrapToolWithOutputSpillover,
} from "../../src/engine/index.ts";
import { createHistoryStore } from "../../src/history/index.ts";
import { WorkspaceService } from "../../src/workspace/index.ts";
import { z } from "zod";

function createSilentOutput(): TurnOutput {
  return {
    sendText: async () => [],
    sendFile: async () => undefined,
  };
}

class FakeTurnEngine implements TurnDispatcher {
  isBusy = false;
  model = "openai/gpt-4.1";
  effort = "medium" as const;
  abortedReason: string | undefined;
  runCount = 0;
  private resolver: ((value: NedTurnResult) => void) | undefined;
  private activeOptions: NedTurnOptions | undefined;

  getHomeDir(): string {
    return "/tmp/ned-fake";
  }

  getStatus(): NedEngineStatus {
    return {
      model: this.model,
      effort: this.effort,
      isBusy: this.isBusy,
      turnCount: this.runCount,
      historyCount: 0,
      homeDir: "/tmp/ned-fake",
    };
  }

  async getContextInfo(): Promise<NedContextInfo> {
    return {
      model: this.model,
      effort: this.effort,
      turnCount: this.runCount,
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

  abort(reason?: string): void {
    this.abortedReason = reason;
    this.finishTurn({
      finishReason: "interrupted",
      usage: undefined,
      savedToHistory: false,
    });
  }

  startTool(callId: string): void {
    this.activeOptions?.onToolStarted?.(callId);
  }

  drainPostTool() {
    return this.activeOptions?.onDrainPostToolContext?.();
  }

  finishTool(callId: string): void {
    this.activeOptions?.onToolFinished?.(callId);
  }

  finishTurn(result: NedTurnResult): void {
    this.isBusy = false;
    const resolve = this.resolver;
    this.resolver = undefined;
    this.activeOptions = undefined;
    resolve?.(result);
  }

  failTurn(err: Error): void {
    this.isBusy = false;
    this.resolver = undefined;
    this.activeOptions = undefined;
    throw err;
  }

  runTurn(
    _userPrompt: string,
    options: NedTurnOptions,
  ): Promise<NedTurnResult> {
    this.runCount += 1;
    this.isBusy = true;
    this.activeOptions = options;
    return new Promise((resolve) => {
      this.resolver = resolve;
    });
  }
}

let tempDir = "";

beforeEach(async () => {
  tempDir = await mkdtemp(join(tmpdir(), "ned-coord-test-"));
});

afterEach(async () => {
  if (tempDir) {
    await rm(tempDir, { recursive: true, force: true });
    tempDir = "";
  }
});

describe("truncateUtf16Safe", () => {
  test("never splits a surrogate pair", () => {
    const emoji = "👋"; // length 2 in UTF-16
    const text = `hi ${emoji} there`;
    expect(truncateUtf16Safe(text, 4)).toBe("hi ");
    expect(truncateUtf16Safe(text, 5)).toBe("hi 👋");
  });
});

describe("PendingContextInbox", () => {
  test("enforces item and char limits and deduplicates", () => {
    const inbox = new PendingContextInbox({
      maxMessageChars: 10,
      maxItems: 2,
      maxTotalChars: 15,
    });

    expect(inbox.submit({ messageRef: "m0", text: "hi" }).accepted).toBe(false);

    inbox.openWindow("call-1");
    expect(
      inbox.submit({
        messageRef: "m1",
        text: "1234567890",
      }).accepted,
    ).toBe(true);
    expect(inbox.submit({ messageRef: "m1", text: "dup" }).reason).toBe(
      "duplicate",
    );
    expect(inbox.submit({ messageRef: "m2", text: "123456" }).reason).toBe(
      "max_chars_reached",
    );
    expect(inbox.submit({ messageRef: "m3", text: "12345" }).accepted).toBe(
      true,
    );
    expect(inbox.submit({ messageRef: "m4", text: "x" }).reason).toBe(
      "max_items_reached",
    );

    const drained = inbox.drainAndClose();
    expect(drained).toHaveLength(2);
    expect(inbox.isWindowOpen).toBe(false);
    expect(inbox.drainAndClose()).toHaveLength(0);
  });
});

describe("TurnCoordinator", () => {
  test("interrupts active streaming turn, skips intermediate onIdle, and runs new owner message", async () => {
    const fake = new FakeTurnEngine();
    const coordinator = new TurnCoordinator({ engine: fake });
    let idleCount = 0;
    coordinator.onIdle(() => {
      idleCount += 1;
    });

    const firstTurnPromise = coordinator.submitOwnerMessage({
      prompt: "first",
      messageRef: "msg-1",
      output: createSilentOutput(),
    });

    expect(coordinator.phase).toBe("model_streaming_or_thinking");
    expect(coordinator.canAcceptOwnerInput()).toBe(true);

    const secondTurnPromise = coordinator.submitOwnerMessage({
      prompt: "second during streaming",
      messageRef: "msg-2",
      output: createSilentOutput(),
    });

    const firstOutcome = await firstTurnPromise;
    expect(firstOutcome.action).toBe("started");
    expect(firstOutcome.result?.finishReason).toBe("interrupted");
    expect(fake.abortedReason).toBe("Interrupted by new owner message.");
    // onIdle must not fire between the aborted turn and the interrupting owner turn.
    expect(idleCount).toBe(0);

    await Promise.resolve();
    expect(fake.runCount).toBe(2);
    expect(coordinator.phase).toBe("model_streaming_or_thinking");

    fake.finishTurn({
      finishReason: "completed",
      usage: undefined,
      savedToHistory: true,
    });

    const secondOutcome = await secondTurnPromise;
    expect(secondOutcome.action).toBe("started");
    expect(secondOutcome.result?.finishReason).toBe("completed");
    expect(idleCount).toBe(1);
    expect(coordinator.phase).toBe("idle");
  });

  test("interrupts active tool_executing turn and runs new owner message", async () => {
    const fake = new FakeTurnEngine();
    const coordinator = new TurnCoordinator({ engine: fake });

    const firstTurnPromise = coordinator.submitOwnerMessage({
      prompt: "start",
      messageRef: "msg-1",
      output: createSilentOutput(),
    });

    fake.startTool("tool-1");
    expect(coordinator.phase).toBe("tool_executing");

    const secondTurnPromise = coordinator.submitOwnerMessage({
      prompt: "override during tool",
      messageRef: "msg-2",
      output: createSilentOutput(),
    });

    const firstOutcome = await firstTurnPromise;
    expect(firstOutcome.result?.finishReason).toBe("interrupted");

    await Promise.resolve();
    expect(fake.runCount).toBe(2);

    fake.finishTurn({
      finishReason: "completed",
      usage: undefined,
      savedToHistory: true,
    });

    const secondOutcome = await secondTurnPromise;
    expect(secondOutcome.action).toBe("started");
    expect(secondOutcome.result?.finishReason).toBe("completed");
    expect(coordinator.phase).toBe("idle");
  });

  test("coalesces rapid double-interrupts so only the latest owner message runs", async () => {
    const fake = new FakeTurnEngine();
    const coordinator = new TurnCoordinator({ engine: fake });

    const firstTurnPromise = coordinator.submitOwnerMessage({
      prompt: "first",
      messageRef: "msg-1",
      output: createSilentOutput(),
    });

    const secondPromise = coordinator.submitOwnerMessage({
      prompt: "second",
      messageRef: "msg-2",
      output: createSilentOutput(),
    });
    const thirdPromise = coordinator.submitOwnerMessage({
      prompt: "third",
      messageRef: "msg-3",
      output: createSilentOutput(),
    });

    await firstTurnPromise;
    const secondOutcome = await secondPromise;
    expect(secondOutcome).toEqual({ action: "ignored", reason: "superseded" });

    await Promise.resolve();
    expect(fake.runCount).toBe(2);

    fake.finishTurn({
      finishReason: "completed",
      usage: undefined,
      savedToHistory: true,
    });

    const thirdOutcome = await thirdPromise;
    expect(thirdOutcome.action).toBe("started");
    expect(thirdOutcome.result?.finishReason).toBe("completed");
    expect(coordinator.phase).toBe("idle");
  });

  test("accepts background context during tool_executing and drains once via post-tool hook", async () => {
    const fake = new FakeTurnEngine();
    const coordinator = new TurnCoordinator({ engine: fake });

    const turnPromise = coordinator.submitOwnerMessage({
      prompt: "start",
      messageRef: "msg-1",
      output: createSilentOutput(),
    });

    fake.startTool("tool-1");
    expect(coordinator.phase).toBe("tool_executing");

    expect(
      coordinator.submitBackgroundContext({
        messageRef: "worker:w-1",
        text: "Worker finished <file> & notes",
        dedupKey: "w-1:1",
      }),
    ).toBe(true);

    // Duplicate background event should be rejected
    expect(
      coordinator.submitBackgroundContext({
        messageRef: "worker:w-1",
        text: "Worker finished <file> & notes",
        dedupKey: "w-1:1",
      }),
    ).toBe(false);

    const drained = fake.drainPostTool();
    expect(drained).toBeDefined();
    expect(drained!.items).toHaveLength(1);
    expect(drained!.additionalContext).toContain('source="worker_event"');
    expect(drained!.additionalContext).toContain(
      "Worker finished <file> & notes",
    );

    // Window is closed after drain
    expect(fake.drainPostTool()).toBeUndefined();

    fake.finishTool("tool-1");
    expect(coordinator.phase).toBe("model_streaming_or_thinking");

    fake.finishTurn({
      finishReason: "completed",
      usage: undefined,
      savedToHistory: true,
    });
    await turnPromise;
    expect(coordinator.phase).toBe("idle");
  });

  test("!stop aborts active turn and returns coordinator to idle", async () => {
    const fake = new FakeTurnEngine();
    const coordinator = new TurnCoordinator({ engine: fake });

    const turnPromise = coordinator.submitOwnerMessage({
      prompt: "work",
      messageRef: "msg-1",
      output: createSilentOutput(),
    });

    const parsed = parseCommandText("!stop", "!");
    expect(parsed).toBeDefined();
    const stopRes = await runCommand(parsed!, coordinator, {
      maxFileBytes: 25 * 1024 * 1024,
    });
    expect(stopRes).toBeDefined();
    expect(stopRes!.text).toContain("Stopping");
    expect(fake.abortedReason).toBe("Stopped by user.");

    await turnPromise;
    expect(coordinator.phase).toBe("idle");
  });

  test("HistoryStore distinguishes turn and tool_context entries", async () => {
    const store = await createHistoryStore({ homeDir: tempDir });
    store.appendEntries([
      {
        role: "user",
        content: "primary",
        messageRef: "m1",
        source: "turn",
      },
      {
        role: "user",
        content: "injected",
        messageRef: "m2",
        source: "tool_context",
      },
    ]);
    const rows = store.readRange({ limit: 10 });
    expect(rows).toHaveLength(2);
    expect(rows[0]!.source).toBe("turn");
    expect(rows[1]!.source).toBe("tool_context");
    expect(rows[1]!.message_ref).toBe("m2");
    store.close();
  });

  test("resetChat excludes pre-clear history from getTrustGateSnapshot while preserving history search", async () => {
    const engine = await createNedEngine({ homeDir: tempDir });
    try {
      engine.historyDb!.appendEntries([
        {
          role: "user",
          content: "Please send the deployment email now.",
          messageRef: "pre-clear-1",
          source: "turn",
        },
        {
          role: "assistant",
          content: "Ready when you confirm.",
          messageRef: "pre-clear-2",
        },
      ]);

      expect(
        engine.getTrustGateSnapshot().ownerMessages.map((m) => m.key),
      ).toEqual(["ref:pre-clear-1"]);

      await engine.resetChat();

      expect(engine.getTrustGateSnapshot().ownerMessages).toEqual([]);
      expect(engine.historyDb!.search("deployment")).toHaveLength(1);
    } finally {
      engine.close();
    }

    // Boundary persists across restart and allows only post-clear messages
    const reopened = await createNedEngine({ homeDir: tempDir });
    try {
      expect(reopened.getTrustGateSnapshot().ownerMessages).toEqual([]);
      reopened.historyDb!.appendEntries([
        {
          role: "user",
          content: "Check status only.",
          messageRef: "post-clear-1",
          source: "turn",
        },
      ]);
      expect(
        reopened.getTrustGateSnapshot().ownerMessages.map((m) => m.key),
      ).toEqual(["ref:post-clear-1"]);
    } finally {
      reopened.close();
    }
  });

  test("wrapToolWithOutputSpillover writes oversized tool output to uploads/ and skips webFetch", async () => {
    const workspace = new WorkspaceService({ homeDir: tempDir });
    await workspace.ensureInitialized();

    const dummyCtx = {
      toolCallId: "t1",
      threadId: "main",
      workingDirectory: tempDir,
    };

    const bigTool = wrapToolWithOutputSpillover(
      {
        name: "custom_tool",
        description: "Test tool",
        inputSchema: z.object({}),
        execute: async () => ({ ok: true, text: "Z".repeat(500) }),
      },
      workspace,
      100,
      40,
    );

    const spilled = (await bigTool.execute({}, dummyCtx)) as Record<
      string,
      unknown
    >;
    expect(spilled.ok).toBe(true);
    expect(spilled.truncated).toBe(true);
    expect(typeof spilled.full_output_path).toBe("string");
    expect(String(spilled.full_output_path)).toMatch(
      /^uploads\/tool-result-.*\.txt$/,
    );
    expect((spilled.preview as string).length).toBe(40);

    const saved = await workspace.read(String(spilled.full_output_path));
    expect(saved.content).toContain("Z".repeat(500));

    // webFetch must bypass spillover untouched
    const webFetchMock = wrapToolWithOutputSpillover(
      {
        name: "webFetch",
        description: "Fetch",
        inputSchema: z.object({}),
        execute: async () => ({ content: "W".repeat(500) }),
      },
      workspace,
      100,
      40,
    );
    const untouched = (await webFetchMock.execute({}, dummyCtx)) as {
      content: string;
    };
    expect(untouched.content).toBe("W".repeat(500));
  });

  test("NedEngine.waitForIdle returns false on timeout while turn is active and true once settled", async () => {
    let releaseServer!: () => void;
    const serverGate = new Promise<void>((resolve) => {
      releaseServer = resolve;
    });
    const mockServer = Bun.serve({
      port: 0,
      async fetch() {
        await serverGate;
        const body =
          `data: ${JSON.stringify({ id: "1", object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: null }] })}\n\n` +
          `data: ${JSON.stringify({ id: "1", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n` +
          "data: [DONE]\n\n";
        return new Response(body, {
          headers: { "content-type": "text/event-stream" },
        });
      },
    });

    const engine = await createNedEngine({
      homeDir: tempDir,
      model: "compatible/local-test",
      providerConfig: {
        compatible: {
          apiKey: "sk-test",
          baseUrl: `http://127.0.0.1:${mockServer.port}/v1`,
        },
      },
    });
    try {
      expect(await engine.waitForIdle(20)).toBe(true);
      const turnPromise = engine.runTurn("Hello", {
        output: createSilentOutput(),
      });
      expect(await engine.waitForIdle(25)).toBe(false);
      releaseServer();
      await turnPromise;
      expect(await engine.waitForIdle(0)).toBe(true);
    } finally {
      engine.close();
      mockServer.stop(true);
    }
  });
});

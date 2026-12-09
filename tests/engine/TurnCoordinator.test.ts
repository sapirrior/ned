import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleCommand } from "../../src/commands/index.ts";
import {
  type NedContextInfo,
  type NedEngineStatus,
  type NedSystemInfo,
  type NedTasksInfo,
  type NedTurnCallbacks,
  type NedTurnResult,
  PendingContextInbox,
  type ResolvedProviderCheck,
  truncateUtf16Safe,
  TurnCoordinator,
  type TurnDispatcher,
} from "../../src/engine/index.ts";
import { createHistoryStore } from "../../src/history/index.ts";

class FakeTurnEngine implements TurnDispatcher {
  isBusy = false;
  model = "openai/gpt-4.1";
  effort = "medium" as const;
  abortedReason: string | undefined;
  runCount = 0;
  private resolver: ((value: NedTurnResult) => void) | undefined;
  private activeCallbacks: NedTurnCallbacks | undefined;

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

  async setModel(model: string): Promise<ResolvedProviderCheck> {
    this.model = model;
    return { model, provider: "openai", baseUrl: "https://api.openai.com/v1" };
  }

  async setEffort(effort: typeof this.effort): Promise<void> {
    this.effort = effort;
  }

  async resetChat(): Promise<void> {}

  abort(reason?: string): void {
    this.abortedReason = reason;
    this.finishTurn({
      text: "",
      finishReason: "interrupted",
      usage: undefined,
      savedToHistory: false,
    });
  }

  startTool(callId: string): void {
    this.activeCallbacks?.onToolStarted?.(callId);
  }

  drainPostTool() {
    return this.activeCallbacks?.onDrainPostToolContext?.();
  }

  finishTool(callId: string): void {
    this.activeCallbacks?.onToolFinished?.(callId);
  }

  finishTurn(result: NedTurnResult): void {
    this.isBusy = false;
    const resolve = this.resolver;
    this.resolver = undefined;
    this.activeCallbacks = undefined;
    resolve?.(result);
  }

  failTurn(err: Error): void {
    this.isBusy = false;
    this.resolver = undefined;
    this.activeCallbacks = undefined;
    throw err;
  }

  runTurn(
    _userPrompt: string,
    callbacksOrOnMessage?:
      | ((text: string) => Promise<string | void> | string | void)
      | NedTurnCallbacks,
  ): Promise<NedTurnResult> {
    this.runCount += 1;
    this.isBusy = true;
    this.activeCallbacks =
      typeof callbacksOrOnMessage === "function"
        ? { onMessage: callbacksOrOnMessage }
        : callbacksOrOnMessage;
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

    expect(
      inbox.submit({ kind: "owner_message", messageId: "m0", text: "hi" })
        .accepted,
    ).toBe(false);

    inbox.openWindow("call-1");
    expect(
      inbox.submit({
        kind: "owner_message",
        messageId: "m1",
        text: "1234567890",
      }).accepted,
    ).toBe(true);
    expect(
      inbox.submit({ kind: "owner_message", messageId: "m1", text: "dup" })
        .reason,
    ).toBe("duplicate");
    expect(
      inbox.submit({ kind: "owner_message", messageId: "m2", text: "123456" })
        .reason,
    ).toBe("max_chars_reached");
    expect(
      inbox.submit({ kind: "owner_message", messageId: "m3", text: "12345" })
        .accepted,
    ).toBe(true);
    expect(
      inbox.submit({ kind: "owner_message", messageId: "m4", text: "x" })
        .reason,
    ).toBe("max_items_reached");

    const drained = inbox.drainAndClose();
    expect(drained).toHaveLength(2);
    expect(inbox.isWindowOpen).toBe(false);
    expect(inbox.drainAndClose()).toHaveLength(0);
  });
});

describe("TurnCoordinator", () => {
  test("serializes concurrent owner messages and ignores input during streaming", async () => {
    const fake = new FakeTurnEngine();
    const coordinator = new TurnCoordinator({ engine: fake });

    const firstTurnPromise = coordinator.submitOwnerMessage({
      prompt: "first",
      messageId: "msg-1",
      callbacks: {},
    });

    expect(coordinator.phase).toBe("model_streaming_or_thinking");

    const secondOutcome = await coordinator.submitOwnerMessage({
      prompt: "second during streaming",
      messageId: "msg-2",
      callbacks: {},
    });
    expect(secondOutcome.action).toBe("ignored");
    expect(fake.runCount).toBe(1);

    fake.finishTurn({
      text: "done",
      finishReason: "completed",
      usage: undefined,
      savedToHistory: true,
    });

    const firstOutcome = await firstTurnPromise;
    expect(firstOutcome.action).toBe("started");
    expect(coordinator.phase).toBe("idle");
  });

  test("accepts messages and reactions during tool_executing and drains once via post-tool hook", async () => {
    const fake = new FakeTurnEngine();
    const coordinator = new TurnCoordinator({ engine: fake });

    const turnPromise = coordinator.submitOwnerMessage({
      prompt: "start",
      messageId: "msg-1",
      callbacks: {},
    });

    fake.startTool("tool-1");
    expect(coordinator.phase).toBe("tool_executing");

    const msgDuringTool = await coordinator.submitOwnerMessage({
      prompt: "Also check <file> & notes",
      messageId: "msg-2",
      callbacks: {},
    });
    expect(msgDuringTool.action).toBe("injected");

    const reactionDuringTool = await coordinator.submitOwnerReaction({
      prompt: "ignored",
      preview: "previous msg",
      messageId: "msg-0",
      emoji: "👍",
      ownerId: "123456789012345678",
      callbacks: {},
    });
    expect(reactionDuringTool.action).toBe("injected");

    // Duplicate reaction should be rejected
    const dupReaction = await coordinator.submitOwnerReaction({
      prompt: "ignored",
      preview: "previous msg",
      messageId: "msg-0",
      emoji: "👍",
      ownerId: "123456789012345678",
      callbacks: {},
    });
    expect(dupReaction.action).toBe("rejected");
    expect(dupReaction.reason).toBe("duplicate");

    const drained = fake.drainPostTool();
    expect(drained).toBeDefined();
    expect(drained!.items).toHaveLength(2);
    expect(drained!.additionalContext).toContain("&lt;file&gt; &amp; notes");
    expect(drained!.additionalContext).toContain('emoji="👍"');

    // Window is closed after drain
    expect(fake.drainPostTool()).toBeUndefined();
    const afterDrain = await coordinator.submitOwnerMessage({
      prompt: "too late",
      messageId: "msg-3",
      callbacks: {},
    });
    expect(afterDrain.action).toBe("rejected");

    fake.finishTool("tool-1");
    expect(coordinator.phase).toBe("model_streaming_or_thinking");

    fake.finishTurn({
      text: "ok",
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
      messageId: "msg-1",
      callbacks: {},
    });

    const stopRes = await handleCommand("!stop", coordinator);
    expect(stopRes.handled).toBe(true);
    expect(stopRes.reply).toContain("Stopping");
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
        discordMessageId: "m1",
        source: "turn",
      },
      {
        role: "user",
        content: "injected",
        discordMessageId: "m2",
        source: "tool_context",
      },
    ]);
    const rows = store.readRange({ limit: 10 });
    expect(rows).toHaveLength(2);
    expect(rows[0]!.source).toBe("turn");
    expect(rows[1]!.source).toBe("tool_context");
    expect(rows[1]!.discord_message_id).toBe("m2");
    store.close();
  });
});

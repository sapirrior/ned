import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createNedEngine, type NedEngine } from "../../src/engine/index.ts";
import { createSettingsStore } from "../../src/settings/index.ts";
import { compactMessages } from "../../src/utils/index.ts";

let tempDir = "";
let server: ReturnType<typeof Bun.serve> | undefined;
let enginesToClose: NedEngine[] = [];

beforeEach(async () => {
  tempDir = await mkdtemp(join(tmpdir(), "ned-compaction-test-"));
  enginesToClose = [];
});

afterEach(async () => {
  for (const engine of enginesToClose) {
    engine.close();
  }
  enginesToClose = [];
  if (server) {
    server.stop(true);
    server = undefined;
  }
  if (tempDir) {
    await rm(tempDir, { recursive: true, force: true });
    tempDir = "";
  }
});

interface RecordedRequest {
  readonly isCompactor: boolean;
  readonly messages: readonly { role: string; content: unknown }[];
}

function isCompactorBody(body: Record<string, unknown>): boolean {
  const messages = Array.isArray(body.messages) ? body.messages : [];
  for (const msg of messages) {
    if (
      msg &&
      typeof msg === "object" &&
      (msg as Record<string, unknown>).role === "system"
    ) {
      const content = String((msg as Record<string, unknown>).content ?? "");
      if (content.includes("conversation compaction assistant")) {
        return true;
      }
    }
  }
  return false;
}

function createChatCompletionJson(
  text: string,
  promptTokens: number,
  completionTokens: number,
): Response {
  return Response.json({
    id: `chatcmpl-${crypto.randomUUID()}`,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: "local-test",
    choices: [
      {
        index: 0,
        message: { role: "assistant", content: text },
        finish_reason: "stop",
      },
    ],
    usage: {
      prompt_tokens: promptTokens,
      completion_tokens: completionTokens,
      total_tokens: promptTokens + completionTokens,
    },
  });
}

function createChatCompletionSse(
  text: string,
  promptTokens: number,
  completionTokens: number,
): Response {
  const id = `chatcmpl-${crypto.randomUUID()}`;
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
          delta: { role: "assistant", content: text },
          finish_reason: null,
        },
      ],
    },
    {
      id,
      object: "chat.completion.chunk",
      created,
      model: "local-test",
      choices: [
        {
          index: 0,
          delta: {},
          finish_reason: "stop",
        },
      ],
      usage: {
        prompt_tokens: promptTokens,
        completion_tokens: completionTokens,
        total_tokens: promptTokens + completionTokens,
      },
    },
  ];
  const body = `${chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("")}data: [DONE]\n\n`;
  return new Response(body, {
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache",
    },
  });
}

describe("Auto-compaction & Compactor workflow", () => {
  test("compacts at >= 75%, reseeds thread, persists across restart, and preserves history.db", async () => {
    const requests: RecordedRequest[] = [];
    // compatible/* assumes 200,000 context tokens -> 75% threshold = 150,000
    let turnPromptTokens = 155_000;

    server = Bun.serve({
      port: 0,
      async fetch(req) {
        const body = (await req.json()) as Record<string, unknown>;
        const messages = (
          Array.isArray(body.messages) ? body.messages : []
        ) as { role: string; content: unknown }[];
        const compactor = isCompactorBody(body);
        requests.push({ isCompactor: compactor, messages });

        if (compactor) {
          return createChatCompletionJson(
            "## Active Goals & User Intent\n- Continue Project Phoenix cleanly.",
            120,
            30,
          );
        }

        const replyText = `Reply #${requests.filter((r) => !r.isCompactor).length}`;
        const response = body.stream
          ? createChatCompletionSse(replyText, turnPromptTokens, 200)
          : createChatCompletionJson(replyText, turnPromptTokens, 200);
        turnPromptTokens = 1_500;
        return response;
      },
    });

    const testModel = "compatible/local-test";
    const settingsStore = await createSettingsStore({
      homeDir: tempDir,
      env: {
        NED_MASTER_DISCORD_ID: "123456789012345678",
        NED_MODEL: testModel,
        COMPATIBLE_API_KEY: "sk-test",
        COMPATIBLE_BASE_URL: `http://127.0.0.1:${server.port}/v1`,
      },
    });

    const engine = await createNedEngine({
      homeDir: tempDir,
      model: testModel,
      settingsStore,
      providerConfig: {
        compatible: {
          apiKey: "sk-test",
          baseUrl: `http://127.0.0.1:${server.port}/v1`,
        },
      },
    });
    enginesToClose.push(engine);

    const silentOutput = {
      sendText: async () => [],
      sendFile: async () => undefined,
    };
    const turn1 = await engine.runTurn("Remember code word PHOENIX-99.", {
      output: silentOutput,
    });
    expect(turn1.finishReason).toBe("completed");
    expect(requests.filter((r) => r.isCompactor)).toHaveLength(0);

    // Next turn sees 155,200 tokens from stepFinished (>= 150,000 = 75% of 200,000) -> auto-compacts first!
    const turn2 = await engine.runTurn("What was our active project?", {
      output: silentOutput,
    });
    expect(turn2.finishReason).toBe("completed");

    const compactorCalls = requests.filter((r) => r.isCompactor);
    const turnCalls = requests.filter((r) => !r.isCompactor);
    expect(compactorCalls).toHaveLength(1);
    expect(turnCalls).toHaveLength(2);

    // Verify Turn 2 model input starts with compacted summary + assistant ack + Turn 2 prompt
    const turn2NonSystem = turnCalls[1]!.messages.filter(
      (m) => m.role !== "system",
    );
    expect(turn2NonSystem.length).toBeGreaterThanOrEqual(3);
    expect(JSON.stringify(turn2NonSystem[0])).toContain("<compacted-context>");
    expect(JSON.stringify(turn2NonSystem[0])).toContain(
      "Continue Project Phoenix cleanly.",
    );
    expect(turn2NonSystem[1]!.role).toBe("assistant");
    expect(JSON.stringify(turn2NonSystem[2])).toContain(
      "What was our active project?",
    );

    // Verify restart loads compacted thread (without Turn 1 raw prompt) and history.db kept all turns
    engine.close();
    const reopened = await createNedEngine({
      homeDir: tempDir,
      model: testModel,
      settingsStore,
      providerConfig: {
        compatible: {
          apiKey: "sk-test",
          baseUrl: `http://127.0.0.1:${server.port}/v1`,
        },
      },
    });
    enginesToClose.push(reopened);

    const reopenedCtx = await reopened.getContextInfo();
    expect(reopenedCtx.turnCount).toBe(2);
    expect(reopenedCtx.totalMessages).toBe(4); // summary user + ack assistant + turn2 user + turn2 assistant

    const historySearch = reopened.historyDb!.search("PHOENIX-99");
    expect(historySearch.length).toBeGreaterThan(0);
  });

  test("does not compact when context is below 75%", async () => {
    const requests: RecordedRequest[] = [];

    server = Bun.serve({
      port: 0,
      async fetch(req) {
        const body = (await req.json()) as Record<string, unknown>;
        const messages = (
          Array.isArray(body.messages) ? body.messages : []
        ) as { role: string; content: unknown }[];
        const compactor = isCompactorBody(body);
        requests.push({ isCompactor: compactor, messages });
        return body.stream
          ? createChatCompletionSse("ok", 5_000, 100)
          : createChatCompletionJson("ok", 5_000, 100);
      },
    });

    const testModel = "compatible/local-test";
    const settingsStore = await createSettingsStore({
      homeDir: tempDir,
      env: {
        NED_MASTER_DISCORD_ID: "123456789012345678",
        NED_MODEL: testModel,
        COMPATIBLE_API_KEY: "sk-test",
      },
    });

    const engine = await createNedEngine({
      homeDir: tempDir,
      model: testModel,
      settingsStore,
      providerConfig: {
        compatible: {
          apiKey: "sk-test",
          baseUrl: `http://127.0.0.1:${server.port}/v1`,
        },
      },
    });
    enginesToClose.push(engine);

    const silentOutput = {
      sendText: async () => [],
      sendFile: async () => undefined,
    };
    await engine.runTurn("Turn 1 message", { output: silentOutput });
    await engine.runTurn("Turn 2 message", { output: silentOutput });

    expect(requests.filter((r) => r.isCompactor)).toHaveLength(0);
    expect((await engine.getContextInfo()).totalMessages).toBe(4);
  });

  test("fails open when compaction fails and keeps existing thread intact", async () => {
    let compactorAttempts = 0;

    server = Bun.serve({
      port: 0,
      async fetch(req) {
        const body = (await req.json()) as Record<string, unknown>;
        if (isCompactorBody(body)) {
          compactorAttempts++;
          return new Response("upstream error", { status: 500 });
        }
        return body.stream
          ? createChatCompletionSse("Main turn still succeeded", 155_000, 200)
          : createChatCompletionJson("Main turn still succeeded", 155_000, 200);
      },
    });

    const testModel = "compatible/local-test";
    const settingsStore = await createSettingsStore({
      homeDir: tempDir,
      env: {
        NED_MASTER_DISCORD_ID: "123456789012345678",
        NED_MODEL: testModel,
        COMPATIBLE_API_KEY: "sk-test",
      },
    });

    const engine = await createNedEngine({
      homeDir: tempDir,
      model: testModel,
      settingsStore,
      providerConfig: {
        compatible: {
          apiKey: "sk-test",
          baseUrl: `http://127.0.0.1:${server.port}/v1`,
        },
      },
    });
    enginesToClose.push(engine);

    const collected: string[] = [];
    const silentOutput = {
      sendText: async () => [],
      sendFile: async () => undefined,
    };
    const collectingOutput = {
      sendText: async (text: string) => {
        collected.push(text);
        return [{ ref: `msg-${collected.length}`, text }];
      },
      sendFile: async () => undefined,
    };

    await engine.runTurn("Turn 1", { output: silentOutput });
    const turn2 = await engine.runTurn("Turn 2", { output: collectingOutput });

    expect(compactorAttempts).toBe(3);
    expect(turn2.finishReason).toBe("completed");
    expect(collected.join("")).toBe("Main turn still succeeded");
    // Thread was NOT wiped or replaced
    expect((await engine.getContextInfo()).totalMessages).toBe(4);
  });

  test("Compactor retries 3 times and merges multi-chunk transcripts sequentially", async () => {
    const promptsSeen: string[] = [];
    let failFirstTwo = 0;

    server = Bun.serve({
      port: 0,
      async fetch(req) {
        const body = (await req.json()) as Record<string, unknown>;
        if (failFirstTwo < 2) {
          failFirstTwo++;
          return new Response("temporary outage", { status: 503 });
        }
        const messages = (
          Array.isArray(body.messages) ? body.messages : []
        ) as { role: string; content: unknown }[];
        const userMsg = messages[messages.length - 1];
        promptsSeen.push(String(userMsg?.content ?? ""));
        return createChatCompletionJson(
          `merged-summary-${promptsSeen.length}`,
          50,
          10,
        );
      },
    });

    const result = await compactMessages({
      model: "compatible/local-test",
      apiKey: "sk-test",
      baseUrl: `http://127.0.0.1:${server.port}/v1`,
      singlePassMaxChars: 60,
      chunkMaxChars: 50,
      retryDelayMs: 5,
      messages: [
        {
          role: "user",
          content: "Chunk one user message about workspace/a.ts",
        },
        { role: "assistant", content: "Chunk one assistant reply finished." },
        {
          role: "user",
          content: "Chunk two user message about workspace/b.ts",
        },
      ],
    });

    expect(result.ok).toBe(true);
    expect(result.error).toBeNull();
    expect(failFirstTwo).toBe(2);
    expect(promptsSeen.length).toBeGreaterThanOrEqual(2);
    expect(result.attempts).toBe(promptsSeen.length + 2);
    expect(promptsSeen[1]).toContain(
      "<previous-summary>\nmerged-summary-1\n</previous-summary>",
    );
    expect(result.summary).toBe(`merged-summary-${promptsSeen.length}`);
  });
});

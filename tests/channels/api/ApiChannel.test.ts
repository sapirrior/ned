import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { request as httpRequest } from "node:http";
import { existsSync } from "node:fs";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ApiChannel } from "../../../src/channels/api/ApiChannel.ts";
import type { ApiConfig } from "../../../src/channels/api/ApiConfig.ts";
import type {
  ChannelHost,
  ChannelLimits,
  CommandReply,
  InboundMessage,
  ParsedCommand,
  TurnOutput,
} from "../../../src/contracts/index.ts";
import { createHistoryStore } from "../../../src/history/index.ts";

const validToken = "ned-test-api-token-with-at-least-32-chars";

function createConfig(overrides: Partial<ApiConfig> = {}): ApiConfig {
  return {
    host: "127.0.0.1",
    port: 0,
    command_prefix: "!",
    allowed_hosts: [],
    allowed_origins: [],
    max_file_bytes: 1024 * 1024,
    ...overrides,
  };
}

function sendRawHttpHost(
  port: number,
  hostHeader: string,
  token: string,
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: "127.0.0.1",
        port,
        path: "/health",
        method: "GET",
        headers: {
          Host: hostHeader,
          Authorization: `Bearer ${token}`,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("error", reject);
    req.end();
  });
}

function connectWs(
  port: number,
  headers: Record<string, string>,
): Promise<{
  ws: WebSocket;
  frames: Array<Record<string, unknown>>;
  waitForFrame: (
    predicate: (frame: Record<string, unknown>) => boolean,
  ) => Promise<Record<string, unknown>>;
}> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, {
      headers,
    } as unknown as string[]);
    const frames: Array<Record<string, unknown>> = [];
    const waiters: Array<{
      predicate: (frame: Record<string, unknown>) => boolean;
      resolve: (frame: Record<string, unknown>) => void;
    }> = [];

    ws.addEventListener("message", (event) => {
      const parsed = JSON.parse(String(event.data)) as Record<string, unknown>;
      frames.push(parsed);
      for (let i = waiters.length - 1; i >= 0; i -= 1) {
        const waiter = waiters[i]!;
        if (waiter.predicate(parsed)) {
          waiters.splice(i, 1);
          waiter.resolve(parsed);
        }
      }
    });

    ws.addEventListener("open", () => {
      resolve({
        ws,
        frames,
        waitForFrame: (predicate) => {
          const existing = frames.find(predicate);
          if (existing) return Promise.resolve(existing);
          return new Promise((res) => {
            waiters.push({ predicate, resolve: res });
          });
        },
      });
    });

    ws.addEventListener("error", () => {
      reject(new Error("WebSocket connection failed"));
    });
  });
}

describe("ApiChannel", () => {
  let tempDir = "";
  let channel: ApiChannel | undefined;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "ned-apich-test-"));
  });

  afterEach(async () => {
    if (channel) {
      await channel.stop();
      channel = undefined;
    }
    if (tempDir) {
      await rm(tempDir, { recursive: true, force: true });
      tempDir = "";
    }
  });

  function createMockHost(overrides: Partial<ChannelHost> = {}): ChannelHost {
    return {
      isIdle: () => true,
      acceptsOwnerInput: () => true,
      submitOwnerMessage: async (_message, output) => {
        await output.sendText("Hello back!");
        return { action: "started" };
      },
      parseCommand: (text, prefix) => {
        const trimmed = text.trim();
        if (!trimmed.startsWith(prefix)) return undefined;
        const body = trimmed.slice(prefix.length).trim();
        const [name = "", ...rest] = body.split(/\s+/);
        return { name, arg: rest.join(" ") };
      },
      runCommand: async (
        command: ParsedCommand,
        _limits: ChannelLimits,
      ): Promise<CommandReply | undefined> => ({
        text: `ran ${command.name}`,
      }),
      ...overrides,
    };
  }

  test("enforces Bearer auth, Host DNS-rebinding guard, Origin/CSWSH guard, and rate limits", async () => {
    channel = new ApiChannel(
      createConfig({ allowed_origins: ["https://trusted.local"] }),
      validToken,
    );
    await channel.start(createMockHost());
    const port = channel.boundPort!;

    // Missing/wrong Bearer -> 401
    const unauth = await fetch(`http://127.0.0.1:${port}/health`);
    expect(unauth.status).toBe(401);
    expect(unauth.headers.get("x-content-type-options")).toBe("nosniff");

    // Disallowed Host (DNS rebinding) -> 403
    const badHost = await sendRawHttpHost(
      port,
      "attacker.evil:8787",
      validToken,
    );
    expect(badHost.status).toBe(403);

    // Disallowed Origin / Sec-Fetch-Site -> 403
    const badOrigin = await fetch(`http://127.0.0.1:${port}/health`, {
      headers: {
        Authorization: `Bearer ${validToken}`,
        Origin: "https://evil.example",
      },
    });
    expect(badOrigin.status).toBe(403);

    const crossSite = await fetch(`http://127.0.0.1:${port}/health`, {
      headers: {
        Authorization: `Bearer ${validToken}`,
        "Sec-Fetch-Site": "cross-site",
      },
    });
    expect(crossSite.status).toBe(403);

    // Allowed Origin + valid Bearer -> 200
    const okRes = await fetch(`http://127.0.0.1:${port}/health`, {
      headers: {
        Authorization: `Bearer ${validToken}`,
        Origin: "https://trusted.local",
      },
    });
    expect(okRes.status).toBe(200);

    // Repeated auth failures -> 429
    for (let i = 0; i < 10; i += 1) {
      await fetch(`http://127.0.0.1:${port}/health`, {
        headers: { Authorization: "Bearer wrong-token" },
      });
    }
    const rateLimited = await fetch(`http://127.0.0.1:${port}/health`, {
      headers: { Authorization: `Bearer ${validToken}` },
    });
    expect(rateLimited.status).toBe(429);
  });

  test("rejects 2nd simultaneous WebSocket connection with 409 Conflict", async () => {
    channel = new ApiChannel(createConfig(), validToken);
    await channel.start(createMockHost());
    const port = channel.boundPort!;

    const client1 = await connectWs(port, {
      Authorization: `Bearer ${validToken}`,
    });
    const hello = await client1.waitForFrame((f) => f.type === "hello");
    expect(hello.channel_id).toBe("api");

    // 2nd HTTP upgrade attempt -> 409 Conflict
    const secondUpgrade = await fetch(`http://127.0.0.1:${port}/ws`, {
      headers: {
        Authorization: `Bearer ${validToken}`,
        Connection: "Upgrade",
        Upgrade: "websocket",
      },
    });
    expect(secondUpgrade.status).toBe(409);

    // Closing client 1 allows client 2 to connect
    client1.ws.close(1000, "done");
    await Bun.sleep(30);

    const client2 = await connectWs(port, {
      Authorization: `Bearer ${validToken}`,
    });
    const hello2 = await client2.waitForFrame((f) => f.type === "hello");
    expect(hello2.channel_id).toBe("api");
    client2.ws.close(1000, "done");
  });

  test("handles messages, deduplicates client_message_id, and runs !commands while turn is active", async () => {
    let releaseTurn: (() => void) | undefined;
    const submitted: InboundMessage[] = [];
    let busy = false;

    channel = new ApiChannel(createConfig(), validToken);
    await channel.start(
      createMockHost({
        acceptsOwnerInput: () => !busy,
        submitOwnerMessage: async (msg, output: TurnOutput) => {
          busy = true;
          submitted.push(msg);
          await new Promise<void>((resolve) => {
            releaseTurn = resolve;
          });
          await output.sendText("Finished turn");
          busy = false;
          return { action: "started" };
        },
        runCommand: async (cmd) => {
          if (cmd.name === "stop") {
            releaseTurn?.();
            return { text: "Stopped active turn." };
          }
          return { text: `ok:${cmd.name}` };
        },
      }),
    );
    const port = channel.boundPort!;
    const client = await connectWs(port, {
      Authorization: `Bearer ${validToken}`,
    });
    await client.waitForFrame((f) => f.type === "hello");

    client.ws.send(
      JSON.stringify({
        type: "message",
        id: "req-1",
        client_message_id: "cmid-1",
        text: "long task",
      }),
    );
    const ack1 = await client.waitForFrame(
      (f) => f.type === "ack" && f.id === "req-1",
    );
    expect(ack1.action).toBe("started");

    // Duplicate client_message_id is ignored
    client.ws.send(
      JSON.stringify({
        type: "message",
        id: "req-dup",
        client_message_id: "cmid-1",
        text: "long task",
      }),
    );
    const ackDup = await client.waitForFrame(
      (f) => f.type === "ack" && f.id === "req-dup",
    );
    expect(ackDup.duplicate).toBe(true);
    expect(ackDup.action).toBe("ignored");

    // !stop command executes while turn is active
    client.ws.send(
      JSON.stringify({ type: "command", id: "cmd-1", text: "!stop" }),
    );
    const cmdReply = await client.waitForFrame(
      (f) => f.type === "command_reply" && f.id === "cmd-1",
    );
    expect(cmdReply.text).toBe("Stopped active turn.");

    const turnText = await client.waitForFrame((f) => f.type === "turn_text");
    expect(turnText.text).toBe("Finished turn");
    const finished = await client.waitForFrame(
      (f) => f.type === "turn_finished",
    );
    expect(finished.action).toBe("started");
    expect(submitted.length).toBe(1);
    client.ws.close(1000, "done");
  });

  test("streams inbound uploads, enforces max_file_bytes, and cleans up deleteAfterSend outbound files", async () => {
    const archivePath = join(tempDir, "backup.tar.gz");
    await Bun.write(archivePath, "archive-payload-bytes");
    const archiveStat = await stat(archivePath);

    let ingestedContent = "";
    channel = new ApiChannel(createConfig({ max_file_bytes: 32 }), validToken);
    await channel.start(
      createMockHost({
        submitOwnerMessage: async (msg, output) => {
          const res = await msg.attachments[0]!.open(AbortSignal.timeout(5000));
          ingestedContent = await res.text();
          await output.sendText("Got file");
          return { action: "started" };
        },
        runCommand: async () => ({
          text: "Archive ready",
          file: {
            filePath: archivePath,
            filename: "backup.tar.gz",
            bytes: archiveStat.size,
            deleteAfterSend: true,
          },
        }),
      }),
    );
    const port = channel.boundPort!;

    // Oversized upload -> 413
    const tooLarge = await fetch(`http://127.0.0.1:${port}/uploads`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${validToken}`,
        "X-Filename": "big.txt",
      },
      body: "x".repeat(64),
    });
    expect(tooLarge.status).toBe(413);

    // Valid upload -> 201
    const uploadRes = await fetch(`http://127.0.0.1:${port}/uploads`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${validToken}`,
        "X-Filename": "../evil/note.txt",
        "Content-Type": "text/plain",
      },
      body: "hello file!",
    });
    expect(uploadRes.status).toBe(201);
    const uploaded = (await uploadRes.json()) as {
      upload_id: string;
      name: string;
    };
    expect(uploaded.name).toBe("note.txt");

    const client = await connectWs(port, {
      Authorization: `Bearer ${validToken}`,
    });
    await client.waitForFrame((f) => f.type === "hello");

    client.ws.send(
      JSON.stringify({
        type: "message",
        text: "read attachment",
        attachment_ids: [uploaded.upload_id],
      }),
    );
    await client.waitForFrame((f) => f.type === "turn_finished");
    expect(ingestedContent).toBe("hello file!");

    // Command with deleteAfterSend file
    client.ws.send(JSON.stringify({ type: "command", text: "!archive" }));
    const reply = (await client.waitForFrame(
      (f) => f.type === "command_reply",
    )) as { file?: { download_url: string } };
    expect(reply.file?.download_url).toStartWith("/files/");

    // Range request -> 206
    const partial = await fetch(
      `http://127.0.0.1:${port}${reply.file!.download_url}`,
      {
        headers: {
          Authorization: `Bearer ${validToken}`,
          Range: "bytes=0-6",
        },
      },
    );
    expect(partial.status).toBe(206);
    expect(await partial.text()).toBe("archive");

    // Full download triggers deleteAfterSend cleanup
    const full = await fetch(
      `http://127.0.0.1:${port}${reply.file!.download_url}`,
      { headers: { Authorization: `Bearer ${validToken}` } },
    );
    expect(full.status).toBe(200);
    expect(full.headers.get("content-security-policy")).toBe(
      "default-src 'none'; sandbox",
    );
    expect(await full.text()).toBe("archive-payload-bytes");
    await Bun.sleep(20);
    expect(existsSync(archivePath)).toBe(false);

    // Disconnected openOwnerOutput() -> undefined
    expect(channel.openOwnerOutput()).toBeDefined();
    client.ws.close(1000, "done");
    await Bun.sleep(30);
    expect(channel.openOwnerOutput()).toBeUndefined();
  });

  test("serves GET /status snapshot with engine, task, worker, and channel state", async () => {
    channel = new ApiChannel(createConfig(), validToken);
    await channel.start(
      createMockHost({
        getStatus: () => ({
          idle: false,
          acceptsInput: true,
          model: "openai/gpt-5",
          mediaModel: "openai/gpt-4o-mini",
          automodModel: "openai/gpt-4o-mini",
          effort: "medium",
          turnCount: 4,
          historyCount: 12,
          activeTasks: 2,
          maxTasks: 20,
          activeWorkers: 1,
          enabledChannels: ["discord", "api"],
          lastActiveChannel: "api",
        }),
      }),
    );

    const res = await fetch(`http://127.0.0.1:${channel.boundPort}/status`, {
      headers: { Authorization: `Bearer ${validToken}` },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toEqual({
      ok: true,
      channel_id: "api",
      idle: false,
      accepts_input: true,
      client_connected: false,
      model: "openai/gpt-5",
      media_model: "openai/gpt-4o-mini",
      automod_model: "openai/gpt-4o-mini",
      effort: "medium",
      turn_count: 4,
      history_count: 12,
      active_tasks: 2,
      max_tasks: 20,
      active_workers: 1,
      enabled_channels: ["discord", "api"],
      last_active_channel: "api",
    });
  });

  test("serves GET /history with cursor pagination, role filtering, search, and strict validation", async () => {
    const history = await createHistoryStore({
      dbPath: join(tempDir, "history.db"),
    });
    try {
      const entries = history.appendEntries([
        { role: "user", content: "first question about GPUI" },
        { role: "tool_call", content: "web_search(gpui)" },
        { role: "tool_result", content: "gpui docs" },
        { role: "assistant", content: "first answer about GPUI" },
        { role: "user", content: "second question" },
        { role: "assistant", content: "second answer" },
      ]);

      channel = new ApiChannel(createConfig(), validToken);
      await channel.start(
        createMockHost({
          getHistory: (options) => history.queryHistory(options),
        }),
      );
      const base = `http://127.0.0.1:${channel.boundPort}`;
      const headers = { Authorization: `Bearer ${validToken}` };

      // Default excludes tool_call/tool_result and respects limit + before_id
      const page1 = await fetch(`${base}/history?limit=2`, { headers });
      expect(page1.status).toBe(200);
      const body1 = (await page1.json()) as {
        messages: Array<{ id: number; role: string; content: string }>;
        has_more: boolean;
      };
      expect(body1.has_more).toBe(true);
      expect(body1.messages.map((m) => m.content)).toEqual([
        "second question",
        "second answer",
      ]);

      const page2 = await fetch(
        `${base}/history?limit=2&before_id=${body1.messages[0]!.id}`,
        { headers },
      );
      expect(page2.status).toBe(200);
      const body2 = (await page2.json()) as {
        messages: Array<{ id: number; role: string; content: string }>;
        has_more: boolean;
      };
      expect(body2.has_more).toBe(false);
      expect(body2.messages.map((m) => m.content)).toEqual([
        "first question about GPUI",
        "first answer about GPUI",
      ]);

      // Catch-up with after_id and include_tools=true
      const catchup = await fetch(
        `${base}/history?after_id=${entries[0]!.id}&include_tools=true&limit=2`,
        { headers },
      );
      expect(catchup.status).toBe(200);
      const catchupBody = (await catchup.json()) as {
        messages: Array<{ role: string; content: string }>;
        has_more: boolean;
      };
      expect(catchupBody.has_more).toBe(true);
      expect(catchupBody.messages.map((m) => m.role)).toEqual([
        "tool_call",
        "tool_result",
      ]);

      // FTS5 search
      const search = await fetch(`${base}/history?q=GPUI`, { headers });
      expect(search.status).toBe(200);
      const searchBody = (await search.json()) as {
        messages: Array<{ content: string }>;
      };
      expect(searchBody.messages.map((m) => m.content)).toEqual([
        "first question about GPUI",
        "first answer about GPUI",
      ]);

      // Validation errors
      const badCombo = await fetch(`${base}/history?before_id=5&after_id=1`, {
        headers,
      });
      expect(badCombo.status).toBe(400);

      const badLimit = await fetch(`${base}/history?limit=999`, { headers });
      expect(badLimit.status).toBe(400);

      const badIncludeTools = await fetch(`${base}/history?include_tools=yes`, {
        headers,
      });
      expect(badIncludeTools.status).toBe(400);
    } finally {
      history.close();
    }
  });
});

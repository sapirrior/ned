import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type ChannelDescriptor,
  ChannelManager,
} from "../../src/channels/index.ts";
import type {
  ChannelAdapter,
  ChannelHost,
  ChannelLimits,
  CommandReply,
  InboundMessage,
  InboundOutcome,
  ParsedCommand,
  TurnOutput,
} from "../../src/contracts/index.ts";
import { createSettingsStore } from "../../src/settings/index.ts";

interface MockAdapterHandle {
  readonly descriptor: ChannelDescriptor;
  readonly getHost: () => ChannelHost;
  setOnline: (online: boolean) => void;
  readonly output: TurnOutput;
}

function createMockAdapter(id: string): MockAdapterHandle {
  let host: ChannelHost | undefined;
  let online = true;
  const output: TurnOutput = {
    sendText: async () => [],
    sendFile: async () => undefined,
  };

  const adapter: ChannelAdapter = {
    id,
    limits: { maxFileBytes: 1024 * 1024 },
    start: async (receivedHost) => {
      host = receivedHost;
    },
    stop: async () => {},
    openOwnerOutput: () => (online ? output : undefined),
  };

  const descriptor: ChannelDescriptor = {
    id,
    resolveConfig: () => ({ enabled: true }),
    load: async () => ({
      createAdapter: () => adapter,
    }),
  };

  return {
    descriptor,
    getHost: () => {
      if (!host) throw new Error(`Adapter ${id} not started`);
      return host;
    },
    setOnline: (value: boolean) => {
      online = value;
    },
    output,
  };
}

function createInboundMessage(text: string): InboundMessage {
  return {
    messageRef: `msg-${crypto.randomUUID()}`,
    text,
    attachments: [],
  };
}

describe("ChannelManager last-used channel routing", () => {
  let homeDir = "";
  let manager: ChannelManager | undefined;

  beforeEach(async () => {
    homeDir = await mkdtemp(join(tmpdir(), "ned-chmgr-test-"));
  });

  afterEach(async () => {
    if (manager) {
      await manager.stop();
      manager = undefined;
    }
    if (homeDir) {
      await rm(homeDir, { recursive: true, force: true });
      homeDir = "";
    }
  });

  async function startTwoChannels(overrides?: {
    submitOutcome?: (message: InboundMessage) => Promise<InboundOutcome>;
    commandReply?: (
      command: ParsedCommand,
      limits: ChannelLimits,
    ) => Promise<CommandReply | undefined>;
  }) {
    const settings = await createSettingsStore({ homeDir, env: {} });
    const alpha = createMockAdapter("alpha");
    const beta = createMockAdapter("beta");

    const host: ChannelHost = {
      isIdle: () => true,
      acceptsOwnerInput: () => true,
      submitOwnerMessage: async (message, _output) => {
        if (overrides?.submitOutcome) {
          return await overrides.submitOutcome(message);
        }
        return { action: "started" };
      },
      parseCommand: (text, prefix) => {
        if (!text.startsWith(prefix)) return undefined;
        return { name: text.slice(prefix.length).trim(), arg: "" };
      },
      runCommand: async (command, limits) => {
        if (overrides?.commandReply) {
          return await overrides.commandReply(command, limits);
        }
        return { text: `ran ${command.name}` };
      },
    };

    manager = new ChannelManager({
      descriptors: [alpha.descriptor, beta.descriptor],
      settings,
      env: {},
      host,
    });
    await manager.start();
    return { manager, alpha, beta };
  }

  test("defaults to the first available adapter before any inbound activity", async () => {
    const { manager, alpha } = await startTwoChannels();
    expect(manager.ownerOutput()).toBe(alpha.output);
  });

  test("routes ownerOutput() to the channel that last submitted an accepted message", async () => {
    const { manager, alpha, beta } = await startTwoChannels({
      submitOutcome: async (msg) =>
        msg.text === "inject" ? { action: "injected" } : { action: "started" },
    });

    await beta
      .getHost()
      .submitOwnerMessage(createInboundMessage("hello"), beta.output);
    expect(manager.ownerOutput()).toBe(beta.output);

    await alpha
      .getHost()
      .submitOwnerMessage(createInboundMessage("inject"), alpha.output);
    expect(manager.ownerOutput()).toBe(alpha.output);
  });

  test("routes ownerOutput() to the channel that last ran a command", async () => {
    const { manager, alpha, beta } = await startTwoChannels();

    await beta
      .getHost()
      .submitOwnerMessage(createInboundMessage("hi"), beta.output);
    expect(manager.ownerOutput()).toBe(beta.output);

    await alpha
      .getHost()
      .runCommand({ name: "status", arg: "" }, { maxFileBytes: 1024 });
    expect(manager.ownerOutput()).toBe(alpha.output);
  });

  test("does not switch last-used channel on ignored or rejected outcomes", async () => {
    const { manager, alpha, beta } = await startTwoChannels({
      submitOutcome: async (msg) => {
        if (msg.text === "busy") return { action: "ignored", reason: "busy" };
        if (msg.text === "bad")
          return { action: "rejected", reason: "attachment_ingestion_failed" };
        return { action: "started" };
      },
      commandReply: async (cmd) =>
        cmd.name === "ignored" ? undefined : { text: "ok" },
    });

    await alpha
      .getHost()
      .submitOwnerMessage(createInboundMessage("ok"), alpha.output);
    expect(manager.ownerOutput()).toBe(alpha.output);

    await beta
      .getHost()
      .submitOwnerMessage(createInboundMessage("busy"), beta.output);
    await beta
      .getHost()
      .submitOwnerMessage(createInboundMessage("bad"), beta.output);
    await beta
      .getHost()
      .runCommand({ name: "ignored", arg: "" }, { maxFileBytes: 1024 });
    expect(manager.ownerOutput()).toBe(alpha.output);
  });

  test("falls back to another active adapter when last-used channel is offline", async () => {
    const { manager, alpha, beta } = await startTwoChannels();

    await beta
      .getHost()
      .submitOwnerMessage(createInboundMessage("hi"), beta.output);
    expect(manager.ownerOutput()).toBe(beta.output);

    beta.setOnline(false);
    expect(manager.ownerOutput()).toBe(alpha.output);

    beta.setOnline(true);
    expect(manager.ownerOutput()).toBe(beta.output);
  });
});

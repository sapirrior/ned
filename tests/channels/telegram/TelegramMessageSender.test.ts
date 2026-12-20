import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { splitTelegramMessage } from "../../../src/channels/telegram/TelegramMarkdown.ts";
import {
  OutboundTelegramTurnQueue,
  TelegramMessageSender,
  type TelegramTarget,
} from "../../../src/channels/telegram/TelegramMessageSender.ts";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("splitTelegramMessage", () => {
  test("never exceeds 4096 chars and never splits surrogate pairs", () => {
    const text = "😀".repeat(2500);
    const chunks = splitTelegramMessage(text, 3900);
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(4096);
      expect(chunk).not.toMatch(/[\uD800-\uDBFF]$/);
    }
  });

  test("preserves fenced code blocks across chunks", () => {
    const body = Array.from(
      { length: 120 },
      (_, i) => `const x${i} = ${i};`,
    ).join("\n");
    const text = `\`\`\`ts\n${body}\n\`\`\``;
    const chunks = splitTelegramMessage(text, 500);
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(chunk.startsWith("```ts\n")).toBe(true);
      expect(chunk.endsWith("```")).toBe(true);
    }
  });
});

describe("TelegramMessageSender and OutboundTelegramTurnQueue", () => {
  test("falls back to plain text when Telegram rejects MarkdownV2 entities", async () => {
    const calls: Array<{ text: string; parseMode?: string }> = [];
    const target: TelegramTarget = {
      sendMessage: async (text, options) => {
        calls.push({ text, parseMode: options?.parse_mode });
        if (options?.parse_mode === "MarkdownV2") {
          throw new Error("Bad Request: can't parse entities at byte offset 5");
        }
        return { message_id: calls.length };
      },
      sendDocument: async () => ({ message_id: 99 }),
    };

    const sender = new TelegramMessageSender();
    const sent = await sender.sendText(target, "Unescaped . dot!");
    expect(sent).toHaveLength(1);
    expect(calls).toEqual([
      { text: "Unescaped . dot!", parseMode: "MarkdownV2" },
      { text: "Unescaped . dot!", parseMode: undefined },
    ]);
  });

  test("OutboundTelegramTurnQueue serializes text and files in strict order", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ned-tg-queue-"));
    tempDirs.push(dir);
    const filePath = join(dir, "report.txt");
    await Bun.write(filePath, "report contents");

    const order: string[] = [];
    const target: TelegramTarget = {
      sendMessage: async (text) => {
        order.push(`text:${text}`);
        return { message_id: order.length };
      },
      sendDocument: async (doc) => {
        order.push(`file:${doc.filename ?? "unknown"}`);
        return { message_id: order.length };
      },
    };

    const queue = new OutboundTelegramTurnQueue(
      target,
      new TelegramMessageSender(),
    );

    await Promise.all([
      queue.sendText("first"),
      queue.sendFile({
        filePath,
        filename: "report.txt",
        bytes: 15,
      }),
      queue.sendText("second"),
    ]);

    expect(order).toEqual(["text:first", "file:report.txt", "text:second"]);
  });
});

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { splitWhatsAppMessage } from "../../../src/channels/whatsapp/WhatsAppMarkdown.ts";
import {
  OutboundWhatsAppTurnQueue,
  WhatsAppMessageSender,
  type WhatsAppTarget,
} from "../../../src/channels/whatsapp/WhatsAppMessageSender.ts";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("splitWhatsAppMessage", () => {
  test("never exceeds 4096 chars and never splits surrogate pairs", () => {
    const text = "😀".repeat(2500);
    const chunks = splitWhatsAppMessage(text, 3900);
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(4096);
      expect(chunk).not.toMatch(/[\uD800-\uDBFF]$/);
    }
  });

  test("preserves fenced code blocks across chunks", () => {
    const body = Array.from({ length: 120 }, (_, i) => `const x${i} = ${i};`).join("\n");
    const text = `\`\`\`ts\n${body}\n\`\`\``;
    const chunks = splitWhatsAppMessage(text, 500);
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(chunk.startsWith("```ts\n")).toBe(true);
      expect(chunk.endsWith("```")).toBe(true);
    }
  });
});

describe("OutboundWhatsAppTurnQueue", () => {
  test("serializes text and document deliveries in strict order", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ned-wa-queue-"));
    tempDirs.push(dir);
    const filePath = join(dir, "report.txt");
    await Bun.write(filePath, "report contents");

    const order: string[] = [];
    const target: WhatsAppTarget = {
      sendText: async (text) => {
        order.push(`text:${text}`);
        return `id-${order.length}`;
      },
      sendDocument: async (file) => {
        order.push(`file:${file.filename}`);
        return `id-${order.length}`;
      },
    };

    const queue = new OutboundWhatsAppTurnQueue(
      target,
      new WhatsAppMessageSender(),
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

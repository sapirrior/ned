import { describe, expect, test } from "bun:test";
import type { MessageCreateOptions } from "discord.js";
import { splitDiscordMessage } from "../../../src/channels/discord/DiscordMarkdown.ts";
import {
  DiscordMessageSender,
  type DmSendTarget,
  OutboundTurnQueue,
} from "../../../src/channels/discord/DiscordMessageSender.ts";

describe("splitDiscordMessage", () => {
  test("never exceeds 2000 chars and never splits surrogate pairs", () => {
    const emojiLine = "👋".repeat(1200); // 2400 UTF-16 code units
    const chunks = splitDiscordMessage(emojiLine, 1900);
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(2000);
      // Verify no lone surrogates exist at boundaries
      const last = chunk.charCodeAt(chunk.length - 1);
      expect(last >= 0xd800 && last <= 0xdbff).toBe(false);
    }
    expect(chunks.join("")).toBe(emojiLine);
  });

  test("preserves fenced code blocks across chunks without empty fences", () => {
    const lines = Array.from(
      { length: 80 },
      (_, idx) => `const value${idx} = "some reasonably long TypeScript line";`,
    ).join("\n");
    const input = `Here is the code:\n\n\`\`\`ts\n${lines}\n\`\`\`\n\nDone!`;
    const chunks = splitDiscordMessage(input, 1000);

    expect(chunks.length).toBeGreaterThan(2);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(2000);
      expect(chunk).not.toBe("```");
      expect(chunk).not.toBe("```ts\n```");
      // Every chunk must have balanced ``` fences
      const fenceCount = (chunk.match(/^```/gm) ?? []).length;
      expect(fenceCount % 2).toBe(0);
    }
    expect(chunks[0]).toContain("```ts");
    expect(chunks[chunks.length - 1]).toContain("Done!");
  });

  test("ignores whitespace-only input", () => {
    expect(splitDiscordMessage("   \n\t  ")).toEqual([]);
  });
});

describe("DiscordMessageSender and OutboundTurnQueue", () => {
  test("sends chunks sequentially with allowedMentions disabled", async () => {
    const sentPayloads: MessageCreateOptions[] = [];
    let counter = 0;
    const target: DmSendTarget = {
      async send(options) {
        sentPayloads.push(options);
        counter += 1;
        return { id: `msg-${counter}` };
      },
    };

    const sender = new DiscordMessageSender({ targetLength: 120 });
    const text = "word ".repeat(60); // 300 chars -> multiple chunks
    const records = await sender.sendText(target, text);

    expect(records.length).toBeGreaterThan(1);
    expect(records.map((r) => r.id)).toEqual(
      records.map((_, idx) => `msg-${idx + 1}`),
    );
    for (const payload of sentPayloads) {
      expect(payload.allowedMentions).toEqual({ parse: [] });
    }
  });

  test("OutboundTurnQueue preserves strict order between text and attachments", async () => {
    const order: string[] = [];
    const queue = new OutboundTurnQueue();

    const p1 = queue.enqueue(async () => {
      await Bun.sleep(15);
      order.push("text-1");
    });
    const p2 = queue.enqueue(async () => {
      order.push("attachment-1");
    });
    const p3 = queue.enqueue(async () => {
      order.push("text-2");
    });

    await Promise.all([p1, p2, p3]);
    expect(order).toEqual(["text-1", "attachment-1", "text-2"]);
  });
});

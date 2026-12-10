import type { MessageCreateOptions } from "discord.js";
import { logger } from "../../utils/index.ts";
import { splitDiscordMessage } from "./DiscordMarkdown.ts";

export interface DmSendTarget {
  send(options: MessageCreateOptions): Promise<{ readonly id: string }>;
}

export interface SentChunkRecord {
  readonly id: string;
  readonly text: string;
}

export interface DiscordMessageSenderOptions {
  readonly targetLength?: number;
}

export class DiscordMessageSender {
  private readonly targetLength: number;

  constructor(options: DiscordMessageSenderOptions = {}) {
    this.targetLength = options.targetLength ?? 1900;
  }

  async sendText(
    target: DmSendTarget,
    text: string,
  ): Promise<readonly SentChunkRecord[]> {
    const chunks = splitDiscordMessage(text, this.targetLength);
    if (chunks.length === 0) return [];

    const sent: SentChunkRecord[] = [];
    for (let i = 0; i < chunks.length; i++) {
      const chunk = chunks[i]!;
      try {
        const message = await target.send({
          content: chunk,
          allowedMentions: { parse: [] },
        });
        sent.push({ id: message.id, text: chunk });
      } catch (err) {
        logger.error(
          `Failed sending Discord chunk ${i + 1}/${chunks.length}`,
          err,
          { subsystem: "channels" },
        );
        throw err;
      }
    }
    return sent;
  }

  async sendAttachment(
    target: DmSendTarget,
    options: Omit<MessageCreateOptions, "allowedMentions">,
  ): Promise<string> {
    const message = await target.send({
      ...options,
      allowedMentions: { parse: [] },
    });
    return message.id;
  }
}

export class OutboundTurnQueue {
  private tail: Promise<void> = Promise.resolve();

  enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.tail.then(operation);
    this.tail = next.then(
      () => {},
      () => {},
    );
    return next;
  }
}

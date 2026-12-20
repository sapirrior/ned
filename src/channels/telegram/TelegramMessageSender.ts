import { InputFile } from "grammy";
import type {
  OutboundFile,
  SentMessageRef,
  TurnOutput,
} from "../../contracts/index.ts";
import { logger } from "../../utils/index.ts";
import { splitTelegramMessage } from "./TelegramMarkdown.ts";

export interface TelegramSendResult {
  readonly message_id: number;
}

export interface TelegramTarget {
  sendMessage(
    text: string,
    options?: { readonly parse_mode?: "MarkdownV2" },
  ): Promise<TelegramSendResult>;
  sendDocument(
    document: InputFile,
    options?: { readonly caption?: string },
  ): Promise<TelegramSendResult>;
}

function isEntityParseError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /can't parse entities|parse entities|entity/i.test(msg);
}

/**
 * Sends Telegram text chunks (MarkdownV2 with plain-text fallback) and document files.
 */
export class TelegramMessageSender {
  async sendText(
    target: TelegramTarget,
    text: string,
  ): Promise<readonly SentMessageRef[]> {
    const chunks = splitTelegramMessage(text);
    const sent: SentMessageRef[] = [];

    for (const chunk of chunks) {
      let res: TelegramSendResult;
      try {
        res = await target.sendMessage(chunk, { parse_mode: "MarkdownV2" });
      } catch (err) {
        if (!isEntityParseError(err)) {
          throw err;
        }
        logger.warn(
          "Telegram MarkdownV2 entity parse failed; falling back to plain text.",
          { subsystem: "channels" },
        );
        res = await target.sendMessage(chunk);
      }

      sent.push({
        ref: String(res.message_id),
        text: chunk,
      });
    }

    return sent;
  }

  async sendFile(
    target: TelegramTarget,
    file: OutboundFile,
  ): Promise<SentMessageRef | undefined> {
    const caption = file.caption?.trim()
      ? file.caption.trim().slice(0, 1024)
      : undefined;
    const input = new InputFile(file.filePath, file.filename);
    const res = await target.sendDocument(input, caption ? { caption } : {});
    return {
      ref: String(res.message_id),
      text: caption ?? file.filename,
    };
  }
}

/**
 * Serializes all text and file deliveries for a single turn so chunks and
 * attachments always arrive in strict order.
 */
export class OutboundTelegramTurnQueue implements TurnOutput {
  private readonly target: TelegramTarget;
  private readonly sender: TelegramMessageSender;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(target: TelegramTarget, sender: TelegramMessageSender) {
    this.target = target;
    this.sender = sender;
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const next = this.queue.then(task);
    this.queue = next.catch(() => {});
    return next;
  }

  sendText(text: string): Promise<readonly SentMessageRef[]> {
    return this.enqueue(() => this.sender.sendText(this.target, text));
  }

  sendFile(file: OutboundFile): Promise<SentMessageRef | undefined> {
    return this.enqueue(() => this.sender.sendFile(this.target, file));
  }
}

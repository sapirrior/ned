import type {
  OutboundFile,
  SentMessageRef,
  TurnOutput,
} from "../../contracts/index.ts";
import { splitWhatsAppMessage } from "./WhatsAppMarkdown.ts";

export interface WhatsAppTarget {
  sendText(text: string): Promise<string | undefined>;
  sendDocument(file: OutboundFile): Promise<string | undefined>;
}

/**
 * Sends WhatsApp text chunks and document attachments.
 */
export class WhatsAppMessageSender {
  async sendText(
    target: WhatsAppTarget,
    text: string,
  ): Promise<readonly SentMessageRef[]> {
    const chunks = splitWhatsAppMessage(text);
    const sent: SentMessageRef[] = [];

    for (const chunk of chunks) {
      const msgId = await target.sendText(chunk);
      sent.push({
        ref: msgId ?? `wa-${crypto.randomUUID()}`,
        text: chunk,
      });
    }

    return sent;
  }

  async sendFile(
    target: WhatsAppTarget,
    file: OutboundFile,
  ): Promise<SentMessageRef | undefined> {
    const msgId = await target.sendDocument(file);
    return {
      ref: msgId ?? `wa-file-${crypto.randomUUID()}`,
      text: file.caption ?? file.filename,
    };
  }
}

/**
 * Serializes all text and file deliveries for a single turn so chunks and
 * attachments always arrive in strict order.
 */
export class OutboundWhatsAppTurnQueue implements TurnOutput {
  private readonly target: WhatsAppTarget;
  private readonly sender: WhatsAppMessageSender;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(target: WhatsAppTarget, sender: WhatsAppMessageSender) {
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

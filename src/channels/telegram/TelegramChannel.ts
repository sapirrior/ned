import { rm } from "node:fs/promises";
import { Bot, type Context, InputFile } from "grammy";
import { busyStatusVerbs, idleStatusText } from "../../constants/index.ts";
import type {
  ChannelAdapter,
  ChannelHost,
  ChannelLimits,
  CommandReply,
  InboundAttachment,
  InboundReplyContext,
  TurnOutput,
} from "../../contracts/index.ts";
import { logger } from "../../utils/index.ts";
import { createTelegramAttachmentOpener } from "./TelegramAttachments.ts";
import {
  defaultTelegramMaxFileBytes,
  type TelegramConfig,
} from "./TelegramConfig.ts";
import { escapeTelegramMarkdownV2 } from "./TelegramMarkdown.ts";
import {
  OutboundTelegramTurnQueue,
  TelegramMessageSender,
  type TelegramTarget,
} from "./TelegramMessageSender.ts";

function formatCommandReplyMarkdownV2(reply: CommandReply): string {
  if (!reply.card) {
    return escapeTelegramMarkdownV2(reply.text);
  }

  const lines: string[] = [];
  if (reply.card.title) {
    lines.push(`*${escapeTelegramMarkdownV2(reply.card.title)}*`);
  }
  if (reply.card.description) {
    lines.push(escapeTelegramMarkdownV2(reply.card.description));
  }
  if (reply.card.fields && reply.card.fields.length > 0) {
    for (const field of reply.card.fields) {
      lines.push(
        `\n*${escapeTelegramMarkdownV2(field.name)}*\n${escapeTelegramMarkdownV2(field.value)}`,
      );
    }
  }
  if (reply.card.footer) {
    lines.push(`\n_${escapeTelegramMarkdownV2(reply.card.footer)}_`);
  }
  return lines.join("\n").trim();
}

export class TelegramChannel implements ChannelAdapter {
  readonly id = "telegram";
  readonly limits: ChannelLimits = {
    maxFileBytes: defaultTelegramMaxFileBytes,
  };

  private readonly bot: Bot;
  private readonly config: TelegramConfig;
  private readonly token: string;
  private readonly sender: TelegramMessageSender;
  private host: ChannelHost | undefined;
  private ownerChatId: number | undefined;
  private typingTimer: ReturnType<typeof setInterval> | undefined;
  private presenceBusy = false;
  private lastVerb: string | undefined;
  private started = false;

  constructor(
    config: TelegramConfig,
    token: string,
    sender: TelegramMessageSender = new TelegramMessageSender(),
  ) {
    this.config = config;
    this.token = token.trim();
    this.sender = sender;

    if (!this.token) {
      throw new Error("Missing NED_TELEGRAM_TOKEN.");
    }

    this.bot = new Bot(this.token);
    this.registerHandlers();
  }

  private createTarget(chatId: number): TelegramTarget {
    return {
      sendMessage: async (text, options) => {
        const sent = await this.bot.api.sendMessage(
          chatId,
          text,
          options?.parse_mode ? { parse_mode: options.parse_mode } : undefined,
        );
        return { message_id: sent.message_id };
      },
      sendDocument: async (document, options) => {
        const sent = await this.bot.api.sendDocument(
          chatId,
          document,
          options?.caption ? { caption: options.caption } : undefined,
        );
        return { message_id: sent.message_id };
      },
    };
  }

  private registerHandlers(): void {
    this.bot.catch((err) => {
      logger.error("Telegram bot error", err.error, { subsystem: "channels" });
    });

    this.bot.on("message", async (ctx) => {
      await this.onMessage(ctx).catch((err) => {
        logger.error("Unhandled error in Telegram message handler", err, {
          subsystem: "channels",
        });
      });
    });
  }

  async start(host: ChannelHost): Promise<void> {
    this.host = host;

    const me = await this.bot.api.getMe();
    logger.info(`Connected to Telegram as @${me.username ?? me.id}`, {
      subsystem: "channels",
      ownerId: this.config.owner_id,
    });

    const parsedOwnerId = Number(this.config.owner_id);
    if (Number.isSafeInteger(parsedOwnerId) && parsedOwnerId > 0) {
      this.ownerChatId = parsedOwnerId;
    }

    this.started = true;
    this.applyShortDescriptionStatus(idleStatusText);

    void this.bot
      .start({
        drop_pending_updates: false,
      })
      .catch((err) => {
        if (this.started) {
          logger.error("Telegram polling stopped unexpectedly", err, {
            subsystem: "channels",
          });
        }
      });
  }

  async stop(): Promise<void> {
    this.stopTypingLoop();
    this.started = false;
    await this.bot.stop();
  }

  openOwnerOutput(): TurnOutput | undefined {
    if (this.ownerChatId === undefined) return undefined;
    return new OutboundTelegramTurnQueue(
      this.createTarget(this.ownerChatId),
      this.sender,
    );
  }

  setPresenceState(busy: boolean): void {
    this.presenceBusy = busy;
    if (!busy) {
      this.stopTypingLoop();
      this.applyShortDescriptionStatus(idleStatusText);
      return;
    }

    const verb = this.pickRandomBusyVerb();
    this.applyShortDescriptionStatus(`${verb}...`);
    this.sendTypingIndicator();

    if (!this.typingTimer) {
      this.typingTimer = setInterval(() => {
        if (this.presenceBusy) {
          this.sendTypingIndicator();
        }
      }, 4_000);
      this.typingTimer.unref?.();
    }
  }

  private pickRandomBusyVerb(): string {
    const pool =
      busyStatusVerbs.length > 1 && this.lastVerb
        ? busyStatusVerbs.filter((v) => v !== this.lastVerb)
        : busyStatusVerbs;
    const chosen = pool[Math.floor(Math.random() * pool.length)] ?? "Working";
    this.lastVerb = chosen;
    return chosen;
  }

  private applyShortDescriptionStatus(status: string): void {
    if (!this.started) return;
    void this.bot.api
      .setMyShortDescription(status.slice(0, 120))
      .catch(() => {});
  }

  private sendTypingIndicator(): void {
    if (this.ownerChatId === undefined) return;
    void this.bot.api
      .sendChatAction(this.ownerChatId, "typing")
      .catch(() => {});
  }

  private stopTypingLoop(): void {
    if (this.typingTimer) {
      clearInterval(this.typingTimer);
      this.typingTimer = undefined;
    }
  }

  private extractAttachments(ctx: Context): readonly InboundAttachment[] {
    const msg = ctx.message;
    if (!msg) return [];

    const attachments: InboundAttachment[] = [];

    if (msg.document) {
      attachments.push({
        name: msg.document.file_name || `document-${msg.document.file_id}`,
        mimeType: msg.document.mime_type,
        sizeBytes: msg.document.file_size ?? 0,
        open: createTelegramAttachmentOpener({
          botToken: this.token,
          fileId: msg.document.file_id,
        }),
      });
    }

    if (msg.photo && msg.photo.length > 0) {
      const largest = msg.photo[msg.photo.length - 1]!;
      attachments.push({
        name: `photo-${largest.file_id}.jpg`,
        mimeType: "image/jpeg",
        sizeBytes: largest.file_size ?? 0,
        open: createTelegramAttachmentOpener({
          botToken: this.token,
          fileId: largest.file_id,
        }),
      });
    }

    if (msg.audio) {
      attachments.push({
        name: msg.audio.file_name || `audio-${msg.audio.file_id}.mp3`,
        mimeType: msg.audio.mime_type,
        sizeBytes: msg.audio.file_size ?? 0,
        open: createTelegramAttachmentOpener({
          botToken: this.token,
          fileId: msg.audio.file_id,
        }),
      });
    }

    if (msg.voice) {
      attachments.push({
        name: `voice-${msg.voice.file_id}.ogg`,
        mimeType: msg.voice.mime_type ?? "audio/ogg",
        sizeBytes: msg.voice.file_size ?? 0,
        open: createTelegramAttachmentOpener({
          botToken: this.token,
          fileId: msg.voice.file_id,
        }),
      });
    }

    if (msg.video) {
      attachments.push({
        name: msg.video.file_name || `video-${msg.video.file_id}.mp4`,
        mimeType: msg.video.mime_type ?? "video/mp4",
        sizeBytes: msg.video.file_size ?? 0,
        open: createTelegramAttachmentOpener({
          botToken: this.token,
          fileId: msg.video.file_id,
        }),
      });
    }

    return attachments;
  }

  private extractReplyContext(ctx: Context): InboundReplyContext | undefined {
    const replied = ctx.message?.reply_to_message;
    if (!replied) return undefined;

    const text = (replied.text ?? replied.caption ?? "").trim();
    if (!text) return undefined;

    const author = replied.from?.is_bot
      ? "assistant"
      : (replied.from?.username ?? replied.from?.first_name ?? "owner");

    return {
      messageRef: `tg:${replied.chat.id}:${replied.message_id}`,
      author,
      text,
    };
  }

  private async onMessage(ctx: Context): Promise<void> {
    if (!this.host || !ctx.message || !ctx.from) return;
    if (ctx.from.is_bot) return;
    if (ctx.chat?.type !== "private") return;
    if (String(ctx.from.id) !== this.config.owner_id) return;

    this.ownerChatId = ctx.chat.id;

    const text = (ctx.message.text ?? ctx.message.caption ?? "").trim();
    const attachments = this.extractAttachments(ctx);

    if (!text && attachments.length === 0) return;

    if (text === "/start") {
      await ctx.reply(
        "Hello! I am Ned, your personal AI search assistant. Ask me anything or send a file.",
      );
      return;
    }

    const parsed = this.host.parseCommand(text, this.config.command_prefix);
    if (parsed) {
      const reply = await this.host.runCommand(parsed, this.limits);
      if (!reply) return;

      const target = this.createTarget(ctx.chat.id);
      if (reply.file) {
        try {
          const input = new InputFile(reply.file.filePath, reply.file.filename);
          await this.bot.api.sendDocument(ctx.chat.id, input, {
            caption: reply.text.slice(0, 1024),
          });
        } finally {
          if (reply.file.deleteAfterSend) {
            await rm(reply.file.filePath, { force: true }).catch(() => {});
          }
        }
        return;
      }

      const formatted = formatCommandReplyMarkdownV2(reply);
      try {
        await target.sendMessage(formatted, { parse_mode: "MarkdownV2" });
      } catch {
        await target.sendMessage(reply.text);
      }
      return;
    }

    const replyTo = this.extractReplyContext(ctx);
    const output = new OutboundTelegramTurnQueue(
      this.createTarget(ctx.chat.id),
      this.sender,
    );

    await this.host.submitOwnerMessage(
      {
        messageRef: `tg:${ctx.chat.id}:${ctx.message.message_id}`,
        text,
        attachments,
        ...(replyTo ? { replyTo } : {}),
      },
      output,
    );
  }
}

export function createAdapter(
  config: TelegramConfig,
  env: Readonly<Record<string, string | undefined>>,
): ChannelAdapter {
  const token = env.NED_TELEGRAM_TOKEN?.trim() || "";
  if (!token) {
    throw new Error(
      "Telegram channel is configured in settings.json, but NED_TELEGRAM_TOKEN is missing from environment.",
    );
  }
  return new TelegramChannel(config, token);
}

import {
  AttachmentBuilder,
  ChannelType,
  Client,
  type DMChannel,
  EmbedBuilder,
  Events,
  GatewayIntentBits,
  type Message,
  type PartialDMChannel,
  Partials,
} from "discord.js";
import { handleCommand, isCommandMessage } from "../commands/index.ts";
import {
  defaultCommandPrefix,
  resolveDiscordToken,
} from "../constants/index.ts";
import type { TurnOutput } from "../contracts/index.ts";
import type { TurnCoordinator } from "../engine/index.ts";
import { logger } from "../utils/index.ts";
import {
  formatOwnerMessageWithUploads,
  type UploadService,
} from "../workspace/index.ts";
import {
  DiscordMessageSender,
  OutboundTurnQueue,
} from "./DiscordMessageSender.ts";

export interface DiscordBotOptions {
  readonly token?: string;
  readonly masterId: string;
  readonly commandPrefix?: string;
  readonly coordinator: TurnCoordinator;
  readonly sender?: DiscordMessageSender;
  readonly uploadService?: UploadService;
  readonly onReady?: () => void | Promise<void>;
}

const initialGreeting = "Hello sir! I am Ned, your personal assistant. 👋";

export class NedDiscordBot {
  private readonly client: Client;
  private readonly token: string;
  private readonly masterId: string;
  private readonly commandPrefix: string;
  private readonly coordinator: TurnCoordinator;
  private readonly sender: DiscordMessageSender;
  private readonly uploadService: UploadService | undefined;
  private readonly onReadyCallback: (() => void | Promise<void>) | undefined;
  private ownerDmChannel: DMChannel | undefined;
  private greetingSent = false;

  constructor(options: DiscordBotOptions) {
    this.token = resolveDiscordToken(options.token);
    this.masterId = options.masterId.trim();
    this.commandPrefix = options.commandPrefix ?? defaultCommandPrefix;
    this.coordinator = options.coordinator;
    this.sender = options.sender ?? new DiscordMessageSender();
    this.uploadService = options.uploadService;
    this.onReadyCallback = options.onReady;

    if (!this.token) {
      throw new Error("Missing NED_DISCORD_TOKEN.");
    }
    if (!this.masterId) {
      throw new Error("Missing owner_id in settings.");
    }

    this.client = new Client({
      intents: [GatewayIntentBits.DirectMessages],
      partials: [Partials.Channel],
    });

    this.registerEvents();
  }

  private registerEvents(): void {
    this.client.once(Events.ClientReady, (readyClient) => {
      void this.onReady(readyClient).catch((err) => {
        logger.error("Unhandled error in ClientReady handler", err, {
          subsystem: "channels",
        });
      });
    });

    this.client.on(Events.MessageCreate, (message) => {
      void this.onMessage(message).catch((err) => {
        logger.error("Unhandled error in MessageCreate handler", err, {
          subsystem: "channels",
        });
      });
    });

    this.client.on(Events.Error, (err) => {
      logger.error("Discord client error", err, { subsystem: "channels" });
    });

    this.client.on(Events.Warn, (warning) => {
      logger.warn(`Discord client warning: ${warning}`, {
        subsystem: "channels",
      });
    });

    this.client.on(Events.ShardError, (err, shardId) => {
      logger.error(`Discord shard ${shardId} error`, err, {
        subsystem: "channels",
      });
    });

    this.client.on(Events.ShardDisconnect, (event, shardId) => {
      logger.warn(
        `Discord shard ${shardId} disconnected (code ${event.code})`,
        { subsystem: "channels" },
      );
    });
  }

  private async onReady(readyClient: Client<true>): Promise<void> {
    logger.info(`Ned connected as ${readyClient.user.tag}.`, {
      subsystem: "channels",
    });

    try {
      const master = await readyClient.users.fetch(this.masterId);
      this.ownerDmChannel = await master.createDM();

      if (!this.greetingSent) {
        const status = this.coordinator.getStatus();
        if (status.turnCount === 0 && status.historyCount === 0) {
          this.greetingSent = true;
          await this.ownerDmChannel.send({
            content: initialGreeting,
            allowedMentions: { parse: [] },
          });
        }
      }
    } catch (err) {
      this.greetingSent = false;
      logger.error("Failed to initialize owner DM channel on ready", err, {
        subsystem: "channels",
      });
    }

    if (this.onReadyCallback) {
      await this.onReadyCallback();
    }
  }

  getOwnerDmTurnOutput(): TurnOutput | undefined {
    if (!this.client.isReady() || !this.ownerDmChannel) {
      return undefined;
    }
    return this.createTurnOutput(this.ownerDmChannel);
  }

  private async onMessage(message: Message): Promise<void> {
    if (message.author.bot) return;
    if (message.channel.type !== ChannelType.DM) return;
    if (message.author.id !== this.masterId) return;

    const dmChannel = message.channel;
    const content = message.content;
    const hasAttachments = message.attachments.size > 0;
    if (!content.trim() && !hasAttachments) return;

    if (content.trim() && isCommandMessage(content, this.commandPrefix)) {
      const result = await handleCommand(
        content,
        this.coordinator,
        this.commandPrefix,
      );
      if (!result.ignored) {
        let embed: EmbedBuilder | undefined;
        if (result.embed) {
          embed = new EmbedBuilder()
            .setTitle(result.embed.title)
            .setColor(result.embed.color)
            .addFields(
              result.embed.fields.map((field) => ({
                name: field.name,
                value: field.value,
                inline: field.inline ?? false,
              })),
            );
          if (result.embed.description) {
            embed.setDescription(result.embed.description);
          }
          if (result.embed.footer) {
            embed.setFooter({ text: result.embed.footer });
          }
        }

        if (result.attachment) {
          const attachment = new AttachmentBuilder(result.attachment.buffer, {
            name: result.attachment.filename,
          });
          await this.sender.sendAttachment(dmChannel, {
            ...(embed
              ? { embeds: [embed] }
              : { content: result.reply || undefined }),
            files: [attachment],
          });
        } else if (embed) {
          await this.sender.sendAttachment(dmChannel, { embeds: [embed] });
        } else if (result.reply) {
          await this.sender.sendText(dmChannel, result.reply);
        }
      }
      return;
    }

    if (
      this.coordinator.phase !== "idle" &&
      this.coordinator.phase !== "tool_executing"
    ) {
      return;
    }

    let prompt = content;
    if (hasAttachments && this.uploadService) {
      const incoming = [...message.attachments.values()].map((att) => ({
        id: att.id,
        name: att.name,
        url: att.url,
        contentType: att.contentType,
        size: att.size,
      }));
      const ingestion = await this.uploadService.ingestAttachments(incoming);
      if (ingestion.saved.length === 0 && !content.trim()) {
        const reasons = ingestion.failed
          .map((f) => `${f.originalName}: ${f.reason}`)
          .join("; ");
        await this.sender.sendText(
          dmChannel,
          `Failed to ingest attachment(s): ${reasons}`,
        );
        return;
      }
      prompt = formatOwnerMessageWithUploads({
        messageId: message.id,
        text: content,
        saved: ingestion.saved,
        failed: ingestion.failed,
      });
    }

    const startedTyping = this.coordinator.phase === "idle";
    const typingTimer = startedTyping ? this.startTypingLoop(dmChannel) : null;
    try {
      await this.coordinator.submitOwnerMessage({
        prompt,
        messageRef: message.id,
        output: this.createTurnOutput(dmChannel),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logger.error("Turn execution failed", err, { subsystem: "channels" });
      await this.sender.sendText(dmChannel, `Error: ${msg}`).catch(() => {});
    } finally {
      if (typingTimer) clearInterval(typingTimer);
    }
  }

  private startTypingLoop(
    dmChannel: DMChannel | PartialDMChannel,
  ): ReturnType<typeof setInterval> {
    void dmChannel.sendTyping().catch(() => {});
    return setInterval(() => {
      void dmChannel.sendTyping().catch(() => {});
    }, 8000);
  }

  private createTurnOutput(
    dmChannel: DMChannel | PartialDMChannel,
  ): TurnOutput {
    const queue = new OutboundTurnQueue();
    return {
      sendText: async (text) => {
        const sent = await queue.enqueue(() =>
          this.sender.sendText(dmChannel, text),
        );
        return sent.map((item) => ({ ref: item.id, text: item.text }));
      },
      sendFile: async ({ filePath, filename, caption }) => {
        const messageId = await queue.enqueue(async () => {
          const attachment = new AttachmentBuilder(filePath, {
            name: filename,
          });
          return await this.sender.sendAttachment(dmChannel, {
            content: caption || undefined,
            files: [attachment],
          });
        });
        return messageId ? { ref: messageId, text: caption ?? "" } : undefined;
      },
    };
  }

  async start(): Promise<void> {
    await this.client.login(this.token);
  }

  async stop(): Promise<void> {
    await this.client.destroy();
  }
}

export function createDiscordBot(options: DiscordBotOptions): NedDiscordBot {
  return new NedDiscordBot(options);
}

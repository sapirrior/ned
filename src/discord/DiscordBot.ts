import {
  ActivityType,
  AttachmentBuilder,
  ChannelType,
  Client,
  type DMChannel,
  EmbedBuilder,
  Events,
  GatewayIntentBits,
  type Message,
  type MessageReaction,
  type PartialDMChannel,
  type PartialMessageReaction,
  type PartialUser,
  Partials,
  type User,
} from "discord.js";
import { handleCommand, isCommandMessage } from "../commands/index.ts";
import {
  defaultCommandPrefix,
  resolveDiscordToken,
} from "../constants/index.ts";
import type { NedTurnCallbacks, TurnCoordinator } from "../engine/index.ts";
import { logger } from "../utils/index.ts";
import {
  type BotActivityType,
  type BotPresenceStatus,
  findBestMessageMatch,
  type ReactPayload,
  type ReactResult,
  type StatusController,
  type StatusUpdateRequest,
  type StatusUpdateResult,
} from "../tools/index.ts";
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
const reactionPreviewLimit = 200;

function truncatePreview(text: string, limit = reactionPreviewLimit): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (!normalized) return "(no text)";
  if (normalized.length <= limit) return normalized;
  return `${normalized.slice(0, limit - 3)}...`;
}

const activityTypeMap: Record<BotActivityType, ActivityType> = {
  playing: ActivityType.Playing,
  watching: ActivityType.Watching,
  listening: ActivityType.Listening,
  competing: ActivityType.Competing,
};

export class NedDiscordBot implements StatusController {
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
  private lastPresence:
    | {
        readonly status: BotPresenceStatus;
        readonly activityName?: string;
        readonly activityType?: BotActivityType;
      }
    | undefined;
  private lastStatusUpdateMs = 0;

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
      intents: [
        GatewayIntentBits.DirectMessages,
        GatewayIntentBits.DirectMessageReactions,
      ],
      partials: [Partials.Channel, Partials.Message, Partials.Reaction],
    });

    this.registerEvents();
  }

  private registerEvents(): void {
    this.client.once(Events.ClientReady, (readyClient) => {
      void this.onReady(readyClient).catch((err) => {
        logger.error("Unhandled error in ClientReady handler", err, {
          subsystem: "discord",
        });
      });
    });

    this.client.on(Events.MessageCreate, (message) => {
      void this.onMessage(message).catch((err) => {
        logger.error("Unhandled error in MessageCreate handler", err, {
          subsystem: "discord",
        });
      });
    });

    this.client.on(Events.MessageReactionAdd, (reaction, user) => {
      void this.onReactionAdd(reaction, user).catch((err) => {
        logger.error("Unhandled error in MessageReactionAdd handler", err, {
          subsystem: "discord",
        });
      });
    });

    this.client.on(Events.Error, (err) => {
      logger.error("Discord client error", err, { subsystem: "discord" });
    });

    this.client.on(Events.Warn, (warning) => {
      logger.warn(`Discord client warning: ${warning}`, {
        subsystem: "discord",
      });
    });

    this.client.on(Events.ShardError, (err, shardId) => {
      logger.error(`Discord shard ${shardId} error`, err, {
        subsystem: "discord",
      });
    });

    this.client.on(Events.ShardDisconnect, (event, shardId) => {
      logger.warn(
        `Discord shard ${shardId} disconnected (code ${event.code})`,
        { subsystem: "discord" },
      );
    });
  }

  private async onReady(readyClient: Client<true>): Promise<void> {
    logger.info(`Ned connected as ${readyClient.user.tag}.`, {
      subsystem: "discord",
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
        subsystem: "discord",
      });
    }

    if (this.onReadyCallback) {
      await this.onReadyCallback();
    }
  }

  getOwnerDmTurnCallbacks(): NedTurnCallbacks | undefined {
    if (!this.client.isReady() || !this.ownerDmChannel) {
      return undefined;
    }
    return this.createTurnCallbacks(this.ownerDmChannel);
  }

  setStatus(request: StatusUpdateRequest): StatusUpdateResult {
    if (!this.client.isReady() || !this.client.user) {
      return { ok: false, error: "Discord client is not ready." };
    }

    const nextStatus = request.status ?? this.lastPresence?.status ?? "online";
    const nextActivityName = request.clearActivity
      ? undefined
      : (request.activityName ?? this.lastPresence?.activityName);
    const nextActivityType = request.clearActivity
      ? undefined
      : nextActivityName
        ? (request.activityType ?? this.lastPresence?.activityType ?? "playing")
        : undefined;

    if (
      this.lastPresence &&
      this.lastPresence.status === nextStatus &&
      this.lastPresence.activityName === nextActivityName &&
      this.lastPresence.activityType === nextActivityType
    ) {
      return {
        ok: true,
        status: nextStatus,
        activity_name: nextActivityName,
        activity_type: nextActivityType,
        cleared: request.clearActivity ?? false,
        unchanged: true,
      };
    }

    const nowMs = Date.now();
    if (nowMs - this.lastStatusUpdateMs < 5000) {
      return {
        ok: false,
        error:
          "Status updates are rate-limited; wait a few seconds before updating again.",
      };
    }

    try {
      this.client.user.setPresence({
        status: nextStatus,
        activities: nextActivityName
          ? [
              {
                name: nextActivityName,
                type: activityTypeMap[nextActivityType ?? "playing"],
              },
            ]
          : [],
      });
      this.lastPresence = {
        status: nextStatus,
        activityName: nextActivityName,
        activityType: nextActivityType,
      };
      this.lastStatusUpdateMs = nowMs;
      logger.info(`Updated Discord presence (${nextStatus})`, {
        subsystem: "discord",
      });
      return {
        ok: true,
        status: nextStatus,
        activity_name: nextActivityName,
        activity_type: nextActivityType,
        cleared: request.clearActivity ?? false,
        unchanged: false,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logger.error("Failed to update Discord presence", err, {
        subsystem: "discord",
      });
      return { ok: false, error: msg };
    }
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
        messageId: message.id,
        callbacks: this.createTurnCallbacks(dmChannel),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logger.error("Turn execution failed", err, { subsystem: "discord" });
      await this.sender.sendText(dmChannel, `Error: ${msg}`).catch(() => {});
    } finally {
      if (typingTimer) clearInterval(typingTimer);
    }
  }

  private async onReactionAdd(
    reaction: MessageReaction | PartialMessageReaction,
    user: User | PartialUser,
  ): Promise<void> {
    if (user.bot) return;
    if (user.id !== this.masterId) return;

    try {
      const resolvedReaction = reaction.partial
        ? await reaction.fetch()
        : reaction;
      const resolvedMessage = resolvedReaction.message.partial
        ? await resolvedReaction.message.fetch()
        : resolvedReaction.message;

      if (resolvedMessage.channel.type !== ChannelType.DM) return;

      const emoji = resolvedReaction.emoji.toString();
      const preview = truncatePreview(resolvedMessage.content);
      const hiddenPrompt =
        `[Reaction event] The user reacted with "${emoji}" to message ` +
        `(discord_message_id: ${resolvedMessage.id}): "${preview}"`;

      const startedTyping = this.coordinator.phase === "idle";
      const typingTimer = startedTyping
        ? this.startTypingLoop(resolvedMessage.channel)
        : null;
      try {
        await this.coordinator.submitOwnerReaction({
          prompt: hiddenPrompt,
          preview,
          messageId: resolvedMessage.id,
          emoji,
          ownerId: user.id,
          callbacks: this.createTurnCallbacks(resolvedMessage.channel),
        });
      } finally {
        if (typingTimer) clearInterval(typingTimer);
      }
    } catch (err) {
      logger.error("Failed to handle DM reaction", err, {
        subsystem: "discord",
      });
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

  private createTurnCallbacks(
    dmChannel: DMChannel | PartialDMChannel,
  ): NedTurnCallbacks {
    const queue = new OutboundTurnQueue();
    return {
      onMessage: async (text) => {
        return await queue.enqueue(() => this.sender.sendText(dmChannel, text));
      },
      onArtifact: async ({ filePath, filename, caption }) => {
        return await queue.enqueue(async () => {
          const attachment = new AttachmentBuilder(filePath, {
            name: filename,
          });
          const messageId = await this.sender.sendAttachment(dmChannel, {
            content: caption || undefined,
            files: [attachment],
          });
          return { messageId };
        });
      },
      onReact: async (payload: ReactPayload): Promise<ReactResult> => {
        return await this.reactToDmMessage(dmChannel, payload);
      },
    };
  }

  private async reactToDmMessage(
    dmChannel: DMChannel | PartialDMChannel,
    payload: ReactPayload,
  ): Promise<ReactResult> {
    try {
      if (payload.messageId) {
        const target = await dmChannel.messages.fetch(payload.messageId);
        await target.react(payload.emoji);
        return {
          ok: true,
          emoji: payload.emoji,
          matched_message_id: target.id,
          matched_preview: truncatePreview(target.content),
          match_type: "id",
        };
      }

      const query = payload.messageText ?? "";
      const recent = await dmChannel.messages.fetch({ limit: 50 });
      const candidates = [...recent.values()].sort(
        (a, b) => b.createdTimestamp - a.createdTimestamp,
      );
      const matched = findBestMessageMatch(candidates, query);
      if (!matched) {
        return {
          ok: false,
          emoji: payload.emoji,
          error: "No matching message found in recent DM history.",
        };
      }

      await matched.message.react(payload.emoji);
      return {
        ok: true,
        emoji: payload.emoji,
        matched_message_id: matched.message.id,
        matched_preview: truncatePreview(matched.message.content),
        match_type: matched.matchType,
      };
    } catch (err) {
      return {
        ok: false,
        emoji: payload.emoji,
        error: err instanceof Error ? err.message : String(err),
      };
    }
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

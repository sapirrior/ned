import { rm } from "node:fs/promises";
import {
  ActivityType,
  AttachmentBuilder,
  ChannelType,
  Client,
  type DMChannel,
  Events,
  GatewayIntentBits,
  type Message,
  Options,
  type PartialDMChannel,
  Partials,
} from "discord.js";
import { busyStatusVerbs, idleStatusText } from "../../constants/index.ts";
import type {
  ChannelAdapter,
  ChannelHost,
  ChannelLimits,
  InboundAttachment,
  InboundReplyContext,
  TurnOutput,
} from "../../contracts/index.ts";
import { logger } from "../../utils/index.ts";
import { createDiscordAttachmentOpener } from "./DiscordAttachments.ts";
import {
  defaultDiscordEmbedColor,
  defaultDiscordMaxFileBytes,
  type DiscordConfig,
  resolveDiscordToken,
} from "./DiscordConfig.ts";
import {
  DiscordMessageSender,
  OutboundTurnQueue,
} from "./DiscordMessageSender.ts";
import { renderCard } from "./DiscordRenderer.ts";

const defaultDiscordBotAvatarUrl =
  "https://raw.githubusercontent.com/sapirrior/ned/main/assets/logo.png";

export class DiscordChannel implements ChannelAdapter {
  readonly id = "discord";
  readonly limits: ChannelLimits = {
    maxFileBytes: defaultDiscordMaxFileBytes,
  };

  private readonly client: Client;
  private readonly config: DiscordConfig;
  private readonly token: string;
  private readonly sender: DiscordMessageSender;
  private host: ChannelHost | undefined;
  private ownerDmChannel: DMChannel | undefined;
  private presenceTimer: ReturnType<typeof setInterval> | undefined;
  private presenceBusy = false;
  private lastVerb: string | undefined;

  constructor(
    config: DiscordConfig,
    token: string,
    sender: DiscordMessageSender = new DiscordMessageSender(),
  ) {
    this.config = config;
    this.token = token.trim();
    this.sender = sender;

    if (!this.token) {
      throw new Error("Missing NED_DISCORD_TOKEN.");
    }

    this.client = new Client({
      intents: [GatewayIntentBits.DirectMessages],
      partials: [Partials.Channel],
      makeCache: Options.cacheWithLimits({
        ...Options.DefaultMakeCacheSettings,
        ApplicationCommandManager: 0,
        ApplicationEmojiManager: 0,
        AutoModerationRuleManager: 0,
        BaseGuildEmojiManager: 0,
        DMMessageManager: 0,
        EntitlementManager: 0,
        GuildBanManager: 0,
        GuildEmojiManager: 0,
        GuildForumThreadManager: 0,
        GuildInviteManager: 0,
        GuildMemberManager: 0,
        GuildMessageManager: 0,
        GuildScheduledEventManager: 0,
        GuildStickerManager: 0,
        GuildTextThreadManager: 0,
        MessageManager: 0,
        PresenceManager: 0,
        ReactionManager: 0,
        ReactionUserManager: 0,
        StageInstanceManager: 0,
        ThreadManager: 0,
        ThreadMemberManager: 0,
        VoiceStateManager: 0,
      }),
    });

    this.registerEvents();
  }

  private registerEvents(): void {
    this.client.on(Events.MessageCreate, (message) => {
      void this.onMessage(message).catch((err) => {
        logger.error("Unhandled error in Discord MessageCreate handler", err, {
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

  async start(host: ChannelHost): Promise<void> {
    this.host = host;

    const readyPromise = new Promise<void>((resolve, reject) => {
      this.client.once(Events.ClientReady, (readyClient) => {
        void this.onReady(readyClient).then(resolve, reject);
      });
    });

    try {
      await this.client.login(this.token);
      await readyPromise;
    } catch (err) {
      await this.client.destroy().catch(() => {});
      throw err;
    }
  }

  async stop(): Promise<void> {
    this.clearPresenceTimer();
    await this.client.destroy();
  }

  setPresenceState(busy: boolean): void {
    if (!busy) {
      this.clearPresenceTimer();
      if (this.presenceBusy) {
        this.presenceBusy = false;
        this.applyCustomPresence(idleStatusText);
      }
      return;
    }

    if (this.presenceBusy) {
      return;
    }

    this.presenceBusy = true;
    this.applyCustomPresence(`${this.pickRandomVerb()}...`);
    this.presenceTimer = setInterval(() => {
      if (!this.presenceBusy) return;
      this.applyCustomPresence(`${this.pickRandomVerb()}...`);
    }, 15_000);
  }

  private clearPresenceTimer(): void {
    if (this.presenceTimer) {
      clearInterval(this.presenceTimer);
      this.presenceTimer = undefined;
    }
  }

  private pickRandomVerb(): string {
    if (busyStatusVerbs.length === 0) return "Thinking";
    if (busyStatusVerbs.length === 1) return busyStatusVerbs[0]!;
    let candidate =
      busyStatusVerbs[Math.floor(Math.random() * busyStatusVerbs.length)]!;
    if (candidate === this.lastVerb) {
      const idx = busyStatusVerbs.indexOf(candidate);
      candidate = busyStatusVerbs[(idx + 1) % busyStatusVerbs.length]!;
    }
    this.lastVerb = candidate;
    return candidate;
  }

  private applyCustomPresence(text: string): void {
    if (!this.client.isReady()) return;
    try {
      this.client.user.setPresence({
        status: "online",
        activities: [
          {
            name: text,
            state: text,
            type: ActivityType.Custom,
          },
        ],
      });
    } catch (err) {
      logger.warn(
        `Failed to update Discord presence: ${err instanceof Error ? err.message : String(err)}`,
        { subsystem: "channels" },
      );
    }
  }

  openOwnerOutput(): TurnOutput | undefined {
    if (!this.client.isReady() || !this.ownerDmChannel) {
      return undefined;
    }
    return this.createTurnOutput(this.ownerDmChannel);
  }

  private async onReady(readyClient: Client<true>): Promise<void> {
    logger.info(`Discord connected as ${readyClient.user.tag}.`, {
      subsystem: "channels",
    });

    this.applyCustomPresence(
      this.presenceBusy ? `${this.pickRandomVerb()}...` : idleStatusText,
    );

    try {
      await readyClient.user.setAvatar(defaultDiscordBotAvatarUrl);
    } catch (err) {
      logger.warn(
        `Failed to update Discord bot avatar: ${err instanceof Error ? err.message : String(err)}`,
        { subsystem: "channels" },
      );
    }

    try {
      const master = await readyClient.users.fetch(this.config.owner_id);
      this.ownerDmChannel = await master.createDM();
    } catch (err) {
      logger.error(
        "Failed to initialize Discord owner DM channel on ready",
        err,
        {
          subsystem: "channels",
        },
      );
    }
  }

  private async onMessage(message: Message): Promise<void> {
    if (!this.host) return;
    if (message.author.bot) return;
    if (message.channel.type !== ChannelType.DM) return;
    if (message.author.id !== this.config.owner_id) return;

    const dmChannel = message.channel;
    const content = message.content;
    const hasAttachments = message.attachments.size > 0;
    if (!content.trim() && !hasAttachments) return;

    const parsedCommand = content.trim()
      ? this.host.parseCommand(content, this.config.command_prefix)
      : undefined;

    if (parsedCommand) {
      const reply = await this.host.runCommand(parsedCommand, this.limits);
      if (!reply) return;

      const embed = reply.card
        ? renderCard(reply.card, defaultDiscordEmbedColor)
        : undefined;

      try {
        if (reply.file) {
          const attachment = new AttachmentBuilder(reply.file.filePath, {
            name: reply.file.filename,
          });
          await this.sender.sendAttachment(dmChannel, {
            ...(embed
              ? { embeds: [embed] }
              : { content: reply.text || undefined }),
            files: [attachment],
          });
        } else if (embed) {
          await this.sender.sendAttachment(dmChannel, { embeds: [embed] });
        } else if (reply.text) {
          await this.sender.sendText(dmChannel, reply.text);
        }
      } finally {
        if (reply.file?.deleteAfterSend) {
          await rm(reply.file.filePath, { force: true }).catch(() => {});
        }
      }
      return;
    }

    if (!this.host.acceptsOwnerInput()) {
      return;
    }

    const attachments: InboundAttachment[] = [
      ...message.attachments.values(),
    ].map((att) => ({
      name: att.name,
      mimeType: att.contentType ?? undefined,
      sizeBytes: att.size,
      open: createDiscordAttachmentOpener(att.url),
    }));

    let replyTo: InboundReplyContext | undefined;
    if (message.reference?.messageId) {
      const referenced = await message.fetchReference().catch(() => null);
      const refText = referenced?.content?.trim();
      if (referenced && refText) {
        replyTo = {
          messageRef: referenced.id,
          author: referenced.author.bot ? "assistant" : "owner",
          text: refText,
        };
      }
    }

    const typingTimer = this.startTypingLoop(dmChannel);
    try {
      await this.host.submitOwnerMessage(
        {
          messageRef: message.id,
          text: content,
          attachments,
          ...(replyTo ? { replyTo } : {}),
        },
        this.createTurnOutput(dmChannel),
      );
    } finally {
      clearInterval(typingTimer);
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
}

export function createAdapter(
  config: DiscordConfig,
  env: Readonly<Record<string, string | undefined>>,
): ChannelAdapter {
  return new DiscordChannel(config, resolveDiscordToken(env));
}

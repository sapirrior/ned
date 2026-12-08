import {
  AttachmentBuilder,
  ChannelType,
  Client,
  type DMChannel,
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
import { logger } from "../logger/index.ts";
import {
  findBestMessageMatch,
  type ReactPayload,
  type ReactResult,
} from "../tools/index.ts";

export interface DiscordBotOptions {
  readonly token?: string;
  readonly masterId: string;
  readonly commandPrefix?: string;
  readonly coordinator: TurnCoordinator;
}

const initialGreeting = "Hello sir! I am Ned, your personal assistant. 👋";
const reactionPreviewLimit = 200;

function truncatePreview(text: string, limit = reactionPreviewLimit): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (!normalized) return "(no text)";
  if (normalized.length <= limit) return normalized;
  return `${normalized.slice(0, limit - 3)}...`;
}

function splitMessageChunks(text: string, maxLength = 2000): string[] {
  if (text.length <= maxLength) return [text];

  const chunks: string[] = [];
  let remaining = text;

  while (remaining.length > maxLength) {
    let splitAt = remaining.lastIndexOf("\n", maxLength);
    if (splitAt <= 0) {
      splitAt = remaining.lastIndexOf(" ", maxLength);
    }
    if (splitAt <= 0) {
      splitAt = maxLength;
    }

    chunks.push(remaining.slice(0, splitAt));
    remaining = remaining.slice(splitAt).trimStart();
  }

  if (remaining.length > 0) {
    chunks.push(remaining);
  }

  return chunks;
}

async function sendDmText(
  channel: DMChannel | PartialDMChannel,
  text: string,
): Promise<string | undefined> {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  const sentIds: string[] = [];
  for (const chunk of splitMessageChunks(trimmed)) {
    const sent = await channel.send(chunk);
    sentIds.push(sent.id);
  }
  return sentIds.join(",");
}

export class NedDiscordBot {
  private readonly client: Client;
  private readonly token: string;
  private readonly masterId: string;
  private readonly commandPrefix: string;
  private readonly coordinator: TurnCoordinator;

  constructor(options: DiscordBotOptions) {
    this.token = resolveDiscordToken(options.token);
    this.masterId = options.masterId.trim();
    this.commandPrefix = options.commandPrefix ?? defaultCommandPrefix;
    this.coordinator = options.coordinator;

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
        GatewayIntentBits.MessageContent,
      ],
      partials: [Partials.Channel, Partials.Message, Partials.Reaction],
    });

    this.registerEvents();
  }

  private registerEvents(): void {
    this.client.once(Events.ClientReady, (readyClient) => {
      void this.onReady(readyClient).catch((err) => {
        logger.error("Unhandled error in ClientReady handler", err);
      });
    });

    this.client.on(Events.MessageCreate, (message) => {
      void this.onMessage(message).catch((err) => {
        logger.error("Unhandled error in MessageCreate handler", err);
      });
    });

    this.client.on(Events.MessageReactionAdd, (reaction, user) => {
      void this.onReactionAdd(reaction, user).catch((err) => {
        logger.error("Unhandled error in MessageReactionAdd handler", err);
      });
    });

    this.client.on(Events.Error, (err) => {
      logger.error("Discord client error", err);
    });
  }

  private async onReady(readyClient: Client<true>): Promise<void> {
    logger.attachClient(readyClient);
    logger.log(`Ned connected as ${readyClient.user.tag}.`);

    const status = this.coordinator.getStatus();
    if (status.turnCount === 0 && status.historyCount === 0) {
      try {
        const master = await readyClient.users.fetch(this.masterId);
        await master.send(initialGreeting);
      } catch (err) {
        logger.error("Failed to send initial greeting", err);
      }
    }
  }

  private async onMessage(message: Message): Promise<void> {
    if (message.author.bot) return;
    if (message.channel.type !== ChannelType.DM) return;
    if (message.author.id !== this.masterId) return;

    const dmChannel = message.channel;
    const content = message.content;
    if (!content.trim()) return;

    if (isCommandMessage(content, this.commandPrefix)) {
      const result = await handleCommand(
        content,
        this.coordinator,
        this.commandPrefix,
      );
      if (!result.ignored && result.reply) {
        await sendDmText(dmChannel, result.reply);
      }
      return;
    }

    const startedTyping = this.coordinator.phase === "idle";
    const typingTimer = startedTyping ? this.startTypingLoop(dmChannel) : null;
    try {
      await this.coordinator.submitOwnerMessage({
        prompt: content,
        messageId: message.id,
        callbacks: this.createTurnCallbacks(dmChannel),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logger.error("Turn execution failed", err);
      await sendDmText(dmChannel, `Error: ${msg}`).catch(() => {});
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
      logger.error("Failed to handle DM reaction", err);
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
    return {
      onMessage: async (text) => {
        return await sendDmText(dmChannel, text);
      },
      onArtifact: async ({ filename, content: fileContent, caption }) => {
        const attachment = new AttachmentBuilder(
          Buffer.from(fileContent, "utf8"),
          { name: filename },
        );
        await dmChannel.send({
          content: caption || undefined,
          files: [attachment],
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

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
import { handle_command, is_command_message } from "../commands/index.ts";
import { ned_discord_token, ned_master_id } from "../constants/index.ts";
import type { ned_engine } from "../engine/index.ts";
import { logger } from "../logger/index.ts";
import {
  find_best_message_match,
  type react_payload,
  type react_result,
} from "../tools/index.ts";

export interface discord_bot_options {
  readonly token?: string;
  readonly master_id?: string;
  readonly engine: ned_engine;
}

const initial_greeting = "Hello sir! I am Ned, your personal assistant. 👋";
const reaction_preview_limit = 200;

function truncate_preview(
  text: string,
  limit = reaction_preview_limit,
): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (!normalized) return "(no text)";
  if (normalized.length <= limit) return normalized;
  return `${normalized.slice(0, limit - 3)}...`;
}

function split_message_chunks(text: string, max_length = 2000): string[] {
  if (text.length <= max_length) return [text];

  const chunks: string[] = [];
  let remaining = text;

  while (remaining.length > max_length) {
    let split_at = remaining.lastIndexOf("\n", max_length);
    if (split_at <= 0) {
      split_at = remaining.lastIndexOf(" ", max_length);
    }
    if (split_at <= 0) {
      split_at = max_length;
    }

    chunks.push(remaining.slice(0, split_at));
    remaining = remaining.slice(split_at).trimStart();
  }

  if (remaining.length > 0) {
    chunks.push(remaining);
  }

  return chunks;
}

async function send_dm_text(
  channel: DMChannel | PartialDMChannel,
  text: string,
): Promise<string | undefined> {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  const sent_ids: string[] = [];
  for (const chunk of split_message_chunks(trimmed)) {
    const sent = await channel.send(chunk);
    sent_ids.push(sent.id);
  }
  return sent_ids.join(",");
}

export class ned_discord_bot {
  private readonly client: Client;
  private readonly token: string;
  private readonly master_id: string;
  private readonly engine: ned_engine;

  constructor(options: discord_bot_options) {
    this.token = options.token ?? ned_discord_token;
    this.master_id = options.master_id ?? ned_master_id;
    this.engine = options.engine;

    if (!this.token) {
      throw new Error("Missing NED_DISCORD_TOKEN.");
    }
    if (!this.master_id) {
      throw new Error("Missing NED_MASTER_ID.");
    }

    this.client = new Client({
      intents: [
        GatewayIntentBits.DirectMessages,
        GatewayIntentBits.DirectMessageReactions,
        GatewayIntentBits.MessageContent,
      ],
      partials: [Partials.Channel, Partials.Message, Partials.Reaction],
    });

    this.register_events();
  }

  private register_events(): void {
    this.client.once(Events.ClientReady, (ready_client) => {
      void this.on_ready(ready_client);
    });

    this.client.on(Events.MessageCreate, (message) => {
      void this.on_message(message);
    });

    this.client.on(Events.MessageReactionAdd, (reaction, user) => {
      void this.on_reaction_add(reaction, user);
    });

    this.client.on(Events.Error, (err) => {
      logger.error("Discord client error", err);
    });
  }

  private async on_ready(ready_client: Client<true>): Promise<void> {
    logger.attach_client(ready_client);
    logger.log(`Ned connected as ${ready_client.user.tag}.`);

    const status = this.engine.get_status();
    if (status.turn_count === 0 && status.history_count === 0) {
      try {
        const master = await ready_client.users.fetch(this.master_id);
        await master.send(initial_greeting);
      } catch (err) {
        logger.error("Failed to send initial greeting", err);
      }
    }
  }

  private async on_message(message: Message): Promise<void> {
    if (message.author.bot) return;
    if (message.channel.type !== ChannelType.DM) return;
    if (message.author.id !== this.master_id) return;

    const dm_channel = message.channel;
    const content = message.content;
    if (!content.trim()) return;

    if (is_command_message(content)) {
      const result = await handle_command(content, this.engine);
      if (!result.ignored && result.reply) {
        await send_dm_text(dm_channel, result.reply);
      }
      return;
    }

    if (this.engine.is_busy) {
      return;
    }

    await this.execute_turn_to_dm(dm_channel, content, message.id);
  }

  private async on_reaction_add(
    reaction: MessageReaction | PartialMessageReaction,
    user: User | PartialUser,
  ): Promise<void> {
    if (user.bot) return;
    if (user.id !== this.master_id) return;

    try {
      const resolved_reaction = reaction.partial
        ? await reaction.fetch()
        : reaction;
      const resolved_message = resolved_reaction.message.partial
        ? await resolved_reaction.message.fetch()
        : resolved_reaction.message;

      if (resolved_message.channel.type !== ChannelType.DM) return;
      if (this.engine.is_busy) return;

      const emoji = resolved_reaction.emoji.toString();
      const preview = truncate_preview(resolved_message.content);
      const hidden_prompt =
        `[Reaction event] The user reacted with "${emoji}" to message ` +
        `(discord_message_id: ${resolved_message.id}): "${preview}"`;

      await this.execute_turn_to_dm(resolved_message.channel, hidden_prompt);
    } catch (err) {
      logger.error("Failed to handle DM reaction", err);
    }
  }

  private async execute_turn_to_dm(
    dm_channel: DMChannel | PartialDMChannel,
    prompt: string,
    user_discord_message_id?: string,
  ): Promise<void> {
    await dm_channel.sendTyping().catch(() => {});
    const typing_timer = setInterval(() => {
      void dm_channel.sendTyping().catch(() => {});
    }, 8000);

    try {
      await this.engine.run_turn(prompt, {
        user_discord_message_id,
        on_message: async (text) => {
          return await send_dm_text(dm_channel, text);
        },
        on_artifact: async ({ filename, content: file_content, caption }) => {
          const attachment = new AttachmentBuilder(
            Buffer.from(file_content, "utf8"),
            { name: filename },
          );
          await dm_channel.send({
            content: caption || undefined,
            files: [attachment],
          });
        },
        on_react: async (payload: react_payload): Promise<react_result> => {
          return await this.react_to_dm_message(dm_channel, payload);
        },
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logger.error("Turn execution failed", err);
      await send_dm_text(dm_channel, `Error: ${msg}`).catch(() => {});
    } finally {
      clearInterval(typing_timer);
    }
  }

  private async react_to_dm_message(
    dm_channel: DMChannel | PartialDMChannel,
    payload: react_payload,
  ): Promise<react_result> {
    try {
      if (payload.message_id) {
        const target = await dm_channel.messages.fetch(payload.message_id);
        await target.react(payload.emoji);
        return {
          ok: true,
          emoji: payload.emoji,
          matched_message_id: target.id,
          matched_preview: truncate_preview(target.content),
          match_type: "id",
        };
      }

      const query = payload.message_text ?? "";
      const recent = await dm_channel.messages.fetch({ limit: 50 });
      const candidates = [...recent.values()].sort(
        (a, b) => b.createdTimestamp - a.createdTimestamp,
      );
      const matched = find_best_message_match(candidates, query);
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
        matched_preview: truncate_preview(matched.message.content),
        match_type: matched.match_type,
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
    this.engine.abort("Bot shutting down.");
    this.engine.close();
    await this.client.destroy();
  }
}

export function create_discord_bot(
  options: discord_bot_options,
): ned_discord_bot {
  return new ned_discord_bot(options);
}

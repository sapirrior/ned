import { type Client, EmbedBuilder } from "discord.js";
import { embed_color, ned_master_id } from "../constants/index.ts";

export type log_level = "log" | "warn" | "error";

export interface logger_options {
  readonly master_id?: string;
  readonly color?: number;
  readonly client?: Client;
}

const level_titles: Record<log_level, string> = {
  log: "Log",
  warn: "Warning",
  error: "Error",
};

const max_embed_description_length = 4096;

function truncate_description(text: string): string {
  if (text.length <= max_embed_description_length) return text;
  return `${text.slice(0, max_embed_description_length - 3)}...`;
}

function format_console_line(level: log_level, message: string): string {
  const timestamp = new Date().toISOString();
  return `[${timestamp}] [${level.toUpperCase()}] ${message}`;
}

export class ned_logger {
  private readonly master_id: string;
  private readonly color: number;
  private client: Client | undefined;

  constructor(options: logger_options = {}) {
    this.master_id = options.master_id ?? ned_master_id;
    this.color = options.color ?? embed_color;
    this.client = options.client;
  }

  attach_client(client: Client): void {
    this.client = client;
  }

  log(message: string): void {
    this.emit("log", message);
  }

  warn(message: string): void {
    this.emit("warn", message);
  }

  error(message: string, err?: unknown): void {
    const detail =
      err instanceof Error
        ? `${message}\n\`\`\`\n${err.stack ?? err.message}\n\`\`\``
        : err !== undefined
          ? `${message}\n${String(err)}`
          : message;
    this.emit("error", detail);
  }

  private emit(level: log_level, message: string): void {
    const line = format_console_line(level, message);
    if (level === "error") {
      console.error(line);
    } else if (level === "warn") {
      console.warn(line);
    } else {
      console.log(line);
    }

    void this.send_dm_embed(level, message);
  }

  private async send_dm_embed(
    level: log_level,
    message: string,
  ): Promise<void> {
    if (!this.client || !this.client.isReady() || !this.master_id) {
      return;
    }

    try {
      const user = await this.client.users.fetch(this.master_id);
      const avatar_url = this.client.user.displayAvatarURL();
      const embed = new EmbedBuilder()
        .setColor(this.color)
        .setAuthor({
          name: level_titles[level],
          iconURL: avatar_url,
        })
        .setDescription(truncate_description(message));

      await user.send({ embeds: [embed] });
    } catch (dm_error) {
      console.error(
        format_console_line(
          "error",
          `Failed to send DM log embed: ${dm_error instanceof Error ? dm_error.message : String(dm_error)}`,
        ),
      );
    }
  }
}

export function create_logger(options?: logger_options): ned_logger {
  return new ned_logger(options);
}

export const logger = create_logger();

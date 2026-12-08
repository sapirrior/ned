import { type Client, EmbedBuilder } from "discord.js";
import { defaultEmbedColor } from "../constants/index.ts";

export type LogLevel = "log" | "warn" | "error";

export interface LoggerOptions {
  readonly masterId?: string;
  readonly color?: number;
  readonly client?: Client;
}

const levelTitles: Record<LogLevel, string> = {
  log: "Log",
  warn: "Warning",
  error: "Error",
};

const maxEmbedDescriptionLength = 4096;

function truncateDescription(text: string): string {
  if (text.length <= maxEmbedDescriptionLength) return text;
  return `${text.slice(0, maxEmbedDescriptionLength - 3)}...`;
}

function formatConsoleLine(level: LogLevel, message: string): string {
  const timestamp = new Date().toISOString();
  return `[${timestamp}] [${level.toUpperCase()}] ${message}`;
}

export class NedLogger {
  private masterId: string;
  private color: number;
  private client: Client | undefined;

  constructor(options: LoggerOptions = {}) {
    this.masterId = options.masterId ?? "";
    this.color = options.color ?? defaultEmbedColor;
    this.client = options.client;
  }

  configure(options: { masterId?: string; color?: number }): void {
    if (options.masterId !== undefined) this.masterId = options.masterId;
    if (options.color !== undefined) this.color = options.color;
  }

  attachClient(client: Client): void {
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

  private emit(level: LogLevel, message: string): void {
    const line = formatConsoleLine(level, message);
    if (level === "error") {
      console.error(line);
    } else if (level === "warn") {
      console.warn(line);
    } else {
      console.log(line);
    }

    void this.sendDmEmbed(level, message);
  }

  private async sendDmEmbed(level: LogLevel, message: string): Promise<void> {
    if (!this.client || !this.client.isReady() || !this.masterId) {
      return;
    }

    try {
      const user = await this.client.users.fetch(this.masterId);
      const avatarUrl = this.client.user.displayAvatarURL();
      const embed = new EmbedBuilder()
        .setColor(this.color)
        .setAuthor({
          name: levelTitles[level],
          iconURL: avatarUrl,
        })
        .setDescription(truncateDescription(message));

      await user.send({ embeds: [embed] });
    } catch (dmError) {
      console.error(
        formatConsoleLine(
          "error",
          `Failed to send DM log embed: ${dmError instanceof Error ? dmError.message : String(dmError)}`,
        ),
      );
    }
  }
}

export function createLogger(options?: LoggerOptions): NedLogger {
  return new NedLogger(options);
}

export const logger = createLogger();

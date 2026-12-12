export type LogLevel = "debug" | "info" | "warn" | "error";

export type LogSubsystem =
  | "app"
  | "automod"
  | "channels"
  | "engine"
  | "tool"
  | "mcp"
  | "browser"
  | "tasks"
  | "workers"
  | "workspace"
  | "settings"
  | "history";

export interface LogMetadata {
  readonly subsystem?: LogSubsystem;
  readonly turnId?: string;
  readonly callId?: string;
  readonly taskId?: string;
  readonly workerId?: string;
  readonly messageId?: string;
  readonly durationMs?: number;
  readonly [key: string]: string | number | boolean | undefined;
}

const secretPatterns: readonly RegExp[] = [
  /(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi,
  /(Authorization\s*:\s*)(?:Bearer\s+|Bot\s+|Basic\s+)?[^\s,;]+/gi,
  /\bsk-[A-Za-z0-9_-]{12,}\b/g,
  /\bAIza[0-9A-Za-z_-]{20,}\b/g,
  /\bxai-[A-Za-z0-9_-]{12,}\b/g,
  /\bnvapi-[A-Za-z0-9_-]{12,}\b/g,
  /([?&](?:api_key|key|token|access_token|secret)=)[^&\s]+/gi,
];

export function redactSecrets(input: string): string {
  let output = input;
  for (const pattern of secretPatterns) {
    output = output.replace(pattern, (_match, prefix?: string) =>
      prefix ? `${prefix}[REDACTED]` : "[REDACTED]",
    );
  }
  return output;
}

function formatMetadata(meta?: LogMetadata): string {
  if (!meta) return "";
  const parts: string[] = [];
  for (const [key, value] of Object.entries(meta)) {
    if (key === "subsystem" || value === undefined) continue;
    parts.push(`${key}=${String(value)}`);
  }
  return parts.length > 0 ? ` (${parts.join(" ")})` : "";
}

function formatConsoleLine(
  level: LogLevel,
  message: string,
  meta?: LogMetadata,
): string {
  const timestamp = new Date().toISOString();
  const category = meta?.subsystem ? ` [${meta.subsystem}]` : "";
  const suffix = formatMetadata(meta);
  return `[${timestamp}] [${level.toUpperCase()}]${category} ${redactSecrets(message)}${redactSecrets(suffix)}`;
}

function formatErrorValue(err: unknown): string {
  if (err instanceof Error) {
    return err.stack ?? err.message;
  }
  if (typeof err === "string") {
    return err;
  }
  if (err !== null && typeof err === "object") {
    const record = err as Record<string, unknown>;
    if (typeof record.stack === "string" && record.stack.trim()) {
      return record.stack;
    }
    if (typeof record.message === "string" && record.message.trim()) {
      const prefix =
        typeof record.name === "string" && record.name.trim()
          ? `${record.name}: `
          : "";
      return `${prefix}${record.message}`;
    }
    try {
      return JSON.stringify(err);
    } catch {
      return String(err);
    }
  }
  return String(err);
}

export class NedLogger {
  private minLevel: LogLevel = "info";

  configure(options: { minLevel?: LogLevel }): void {
    if (options.minLevel !== undefined) {
      this.minLevel = options.minLevel;
    }
  }

  debug(message: string, meta?: LogMetadata): void {
    if (this.minLevel !== "debug") return;
    this.emit("debug", message, meta);
  }

  info(message: string, meta?: LogMetadata): void {
    this.emit("info", message, meta);
  }

  log(message: string, meta?: LogMetadata): void {
    this.emit("info", message, meta);
  }

  warn(message: string, meta?: LogMetadata): void {
    this.emit("warn", message, meta);
  }

  error(message: string, err?: unknown, meta?: LogMetadata): void {
    const detail =
      err !== undefined ? `${message}: ${formatErrorValue(err)}` : message;
    this.emit("error", detail, meta);
  }

  private emit(level: LogLevel, message: string, meta?: LogMetadata): void {
    const line = formatConsoleLine(level, message, meta);
    if (level === "error") {
      console.error(line);
    } else if (level === "warn") {
      console.warn(line);
    } else {
      console.log(line);
    }
  }
}

export function createLogger(): NedLogger {
  return new NedLogger();
}

export const logger = createLogger();

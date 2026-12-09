import { lstat, readdir, readFile, realpath } from "node:fs/promises";
import { isAbsolute, join, relative } from "node:path";
import { defaultCommandPrefix, defaultEmbedColor } from "../constants/index.ts";
import type { TurnDispatcher } from "../engine/index.ts";
import { isValidEffort } from "../settings/index.ts";
import { readAllMemories, resolveMemoryFilePath } from "../tools/index.ts";
import { formatBytes, formatNumber } from "../utils/index.ts";

export interface CommandAttachment {
  readonly filename: string;
  readonly buffer: Buffer;
}

export interface CommandEmbedField {
  readonly name: string;
  readonly value: string;
  readonly inline?: boolean;
}

export interface CommandEmbed {
  readonly title: string;
  readonly description?: string;
  readonly color: number;
  readonly fields: readonly CommandEmbedField[];
  readonly footer?: string;
}

export interface CommandResult {
  readonly handled: boolean;
  readonly ignored: boolean;
  readonly reply: string;
  readonly embed?: CommandEmbed;
  readonly attachment?: CommandAttachment;
}

export function isCommandMessage(
  content: string,
  prefix: string = defaultCommandPrefix,
): boolean {
  return content.trimStart().startsWith(prefix);
}

function buildProgressBar(ratio: number, width = 12): string {
  const clamped = Math.max(0, Math.min(1, ratio));
  const filled = Math.round(clamped * width);
  return `${"█".repeat(filled)}${"░".repeat(width - filled)}`;
}

function isInsideDir(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

async function collectHomeFiles(
  rootDir: string,
): Promise<Record<string, Uint8Array>> {
  const realRoot = await realpath(rootDir);
  const files: Record<string, Uint8Array> = {};

  async function walk(currentDir: string, relPrefix: string): Promise<void> {
    const dirents = await readdir(currentDir, { withFileTypes: true });
    for (const dirent of dirents) {
      if (dirent.name.includes(".tmp-")) continue;

      const absPath = join(currentDir, dirent.name);
      const relPath = relPrefix ? `${relPrefix}/${dirent.name}` : dirent.name;
      const stats = await lstat(absPath);

      if (stats.isSymbolicLink()) {
        try {
          const targetReal = await realpath(absPath);
          if (!isInsideDir(realRoot, targetReal)) continue;
        } catch {
          continue;
        }
      }

      if (stats.isDirectory()) {
        await walk(absPath, relPath);
      } else if (stats.isFile()) {
        files[relPath] = await readFile(absPath);
      }
    }
  }

  await walk(realRoot, "");
  return files;
}

export async function handleCommand(
  rawContent: string,
  engine: TurnDispatcher,
  prefix: string = defaultCommandPrefix,
): Promise<CommandResult> {
  const trimmed = rawContent.trim();
  if (!trimmed.startsWith(prefix)) {
    return { handled: false, ignored: false, reply: "" };
  }

  const body = trimmed.slice(prefix.length).trim();
  if (!body) {
    return engine.isBusy
      ? { handled: true, ignored: true, reply: "" }
      : { handled: true, ignored: false, reply: "Unknown command." };
  }

  const firstSpace = body.search(/\s/);
  const name = (
    firstSpace === -1 ? body : body.slice(0, firstSpace)
  ).toLowerCase();
  const arg = firstSpace === -1 ? "" : body.slice(firstSpace + 1).trim();

  if (engine.isBusy && name !== "stop") {
    return { handled: true, ignored: true, reply: "" };
  }

  if (name === "stop") {
    if (!engine.isBusy) {
      return {
        handled: true,
        ignored: false,
        reply: "No active response is running.",
      };
    }
    engine.abort("Stopped by user.");
    return {
      handled: true,
      ignored: false,
      reply: "Stopping active response.",
    };
  }

  if (name === "clear") {
    try {
      await engine.resetChat();
      return { handled: true, ignored: false, reply: "Transcript cleared." };
    } catch (err) {
      return {
        handled: true,
        ignored: false,
        reply: err instanceof Error ? err.message : String(err),
      };
    }
  }

  if (name === "soul") {
    const homeDir = engine.getHomeDir();
    if (!arg) {
      const memories = await readAllMemories(homeDir);
      return {
        handled: true,
        ignored: false,
        reply: memories.soul.trim() ? memories.soul : "(SOUL.md is empty)",
      };
    }

    const soulPath = resolveMemoryFilePath(homeDir, "soul");
    await Bun.write(soulPath, arg);
    return {
      handled: true,
      ignored: false,
      reply: `Updated SOUL.md (${arg.length} chars).`,
    };
  }

  if (name === "model") {
    if (!arg) {
      return {
        handled: true,
        ignored: false,
        reply: `Current model: \`${engine.model}\``,
      };
    }

    try {
      const updated = await engine.setModel(arg);
      return {
        handled: true,
        ignored: false,
        reply: `Model set to \`${updated.model}\`.`,
      };
    } catch (err) {
      return {
        handled: true,
        ignored: false,
        reply: err instanceof Error ? err.message : String(err),
      };
    }
  }

  if (name === "effort") {
    if (!arg) {
      return {
        handled: true,
        ignored: false,
        reply: `Current effort: \`${engine.effort}\``,
      };
    }

    const normalized = arg.toLowerCase();
    if (!isValidEffort(normalized)) {
      return {
        handled: true,
        ignored: false,
        reply:
          "Invalid effort. Valid values: `provider-default`, `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`.",
      };
    }

    await engine.setEffort(normalized);
    return {
      handled: true,
      ignored: false,
      reply: `Effort set to \`${normalized}\`.`,
    };
  }

  if (name === "context") {
    const info = await engine.getContextInfo();
    const reasoning =
      info.usage.reasoningTokens !== undefined && info.usage.reasoningTokens > 0
        ? ` • ${formatNumber(info.usage.reasoningTokens)} reasoning`
        : "";
    const ratio =
      info.contextLimit !== null && info.contextLimit > 0
        ? info.estimatedContextTokens / info.contextLimit
        : null;
    const pctText = ratio !== null ? `${(ratio * 100).toFixed(1)}%` : null;
    const bar = ratio !== null ? `\`[${buildProgressBar(ratio)}]\` ` : "";
    const windowSummary =
      info.contextLimit !== null
        ? `${bar}**~${formatNumber(info.estimatedContextTokens)} / ${formatNumber(info.contextLimit)}** tokens (${pctText})`
        : `**~${formatNumber(info.estimatedContextTokens)}** tokens (limit unknown)`;

    const threadValue = `${formatNumber(info.turnCount)} turns • ${formatNumber(info.totalMessages)} msgs\n${formatNumber(info.userMessages)} user • ${formatNumber(info.assistantMessages)} assistant • ${formatNumber(info.toolCalls)} tools`;
    const tokensValue = `**${formatNumber(info.usage.totalTokens)}** total\n${formatNumber(info.usage.promptTokens)} in • ${formatNumber(info.usage.completionTokens)} out${reasoning}`;
    const memoriesValue = `SOUL: ${formatNumber(info.soulChars)}\nUSER: ${formatNumber(info.userChars)}/${formatNumber(info.userLimit)}\nMEMORY: ${formatNumber(info.memoryChars)}/${formatNumber(info.memoryLimit)}`;

    const embed: CommandEmbed = {
      title: "Context",
      color: defaultEmbedColor,
      description: `\`${info.model}\`\n${windowSummary}`,
      fields: [
        { name: "Active Thread", value: threadValue, inline: true },
        { name: "Thread Tokens", value: tokensValue, inline: true },
        { name: "Memories (chars)", value: memoriesValue, inline: true },
      ],
      footer: `Auto-compacts at 75% • History: ${formatNumber(info.historyCount)} entries`,
    };

    const replyLines = [
      `Model: \`${info.model}\``,
      `Context Window: ${windowSummary}`,
      `Active Thread: ${threadValue.replace("\n", " | ")}`,
      `Thread Tokens: ${tokensValue.replace("\n", " | ")}`,
      `Memories (chars): ${memoriesValue.replaceAll("\n", " | ")}`,
      embed.footer ?? "",
    ].filter(Boolean);

    return {
      handled: true,
      ignored: false,
      reply: replyLines.join("\n"),
      embed,
    };
  }

  if (name === "archive") {
    try {
      const info = await engine.getContextInfo();
      const files = await collectHomeFiles(info.homeDir);
      const fileCount = Object.keys(files).length;
      if (fileCount === 0) {
        return {
          handled: true,
          ignored: false,
          reply: "Ned home directory is empty; nothing to archive.",
        };
      }

      const archive = new Bun.Archive(files, { compress: "gzip" });
      const archiveBytes = await archive.bytes();
      if (archiveBytes.byteLength > info.maxArchiveBytes) {
        return {
          handled: true,
          ignored: false,
          reply: `Archive is too large to send via Discord (${formatBytes(archiveBytes.byteLength)} > ${formatBytes(info.maxArchiveBytes)} limit).`,
        };
      }

      const stamp = new Date()
        .toISOString()
        .replace(/[:.]/g, "-")
        .replace(/Z$/, "Z");
      const filename = `ned-home-${stamp}.tar.gz`;

      return {
        handled: true,
        ignored: false,
        reply: `Backup archive ready: \`${filename}\` (${fileCount} files, ${formatBytes(archiveBytes.byteLength)}).`,
        attachment: {
          filename,
          buffer: Buffer.from(archiveBytes),
        },
      };
    } catch (err) {
      return {
        handled: true,
        ignored: false,
        reply: `Failed to create archive: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  return {
    handled: true,
    ignored: false,
    reply: `Unknown command: \`${prefix}${name}\``,
  };
}

import { lstat, readdir, readFile, realpath } from "node:fs/promises";
import { isAbsolute, join, relative } from "node:path";
import { defaultCommandPrefix, defaultEmbedColor } from "../constants/index.ts";
import type { TurnDispatcher } from "../engine/index.ts";
import { isValidEffort } from "../settings/index.ts";
import { readAllMemories, resolveMemoryFilePath } from "../tools/index.ts";
import { formatBytes, formatDuration, formatNumber } from "../utils/index.ts";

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

const maxEmbedDescriptionChars = 4000;

function embedReply(
  title: string,
  description: string,
  options: {
    fields?: readonly CommandEmbedField[];
    footer?: string;
    reply?: string;
    attachment?: CommandAttachment;
  } = {},
): CommandResult {
  const embedDescription =
    description.length > maxEmbedDescriptionChars
      ? `${description.slice(0, maxEmbedDescriptionChars - 3)}...`
      : description;

  return {
    handled: true,
    ignored: false,
    reply: options.reply ?? description,
    embed: {
      title,
      description: embedDescription,
      color: defaultEmbedColor,
      fields: options.fields ?? [],
      ...(options.footer ? { footer: options.footer } : {}),
    },
    ...(options.attachment ? { attachment: options.attachment } : {}),
  };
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
      : embedReply("Unknown Command", "No command specified.");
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
      return embedReply("Stop", "No active response is running.");
    }
    engine.abort("Stopped by user.");
    return embedReply("Stop", "Stopping active response.");
  }

  if (name === "clear") {
    try {
      await engine.resetChat();
      return embedReply("Transcript Cleared", "Transcript cleared.");
    } catch (err) {
      return embedReply(
        "Clear Failed",
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  if (name === "soul") {
    const homeDir = engine.getHomeDir();
    if (!arg) {
      const memories = await readAllMemories(homeDir);
      const soul = memories.soul;
      if (!soul.trim()) {
        return embedReply("SOUL.md", "(SOUL.md is empty)");
      }
      const footer =
        soul.length > maxEmbedDescriptionChars
          ? `Showing ${formatNumber(maxEmbedDescriptionChars - 3)} / ${formatNumber(soul.length)} chars`
          : `${formatNumber(soul.length)} chars`;
      return embedReply("SOUL.md", soul, { footer });
    }

    const soulPath = resolveMemoryFilePath(homeDir, "soul");
    await Bun.write(soulPath, arg);
    return embedReply(
      "SOUL.md Updated",
      `Updated \`SOUL.md\` (${formatNumber(arg.length)} chars).`,
      { reply: `Updated SOUL.md (${arg.length} chars).` },
    );
  }

  if (name === "model") {
    if (!arg) {
      return embedReply("Model", `Current model: \`${engine.model}\``);
    }

    try {
      const updated = await engine.setModel(arg);
      return embedReply("Model Updated", `Model set to \`${updated.model}\`.`);
    } catch (err) {
      return embedReply(
        "Model Error",
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  if (name === "effort") {
    if (!arg) {
      return embedReply("Effort", `Current effort: \`${engine.effort}\``);
    }

    const normalized = arg.toLowerCase();
    if (!isValidEffort(normalized)) {
      return embedReply(
        "Invalid Effort",
        "Valid values: `provider-default`, `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`.",
        {
          reply:
            "Invalid effort. Valid values: `provider-default`, `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`.",
        },
      );
    }

    await engine.setEffort(normalized);
    return embedReply("Effort Updated", `Effort set to \`${normalized}\`.`);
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

  if (name === "info") {
    const info = engine.getSystemInfo();
    const s = info.settings;
    const runtimeValue = [
      `Platform: \`${info.platform}\` (${info.arch})`,
      `Bun: \`v${info.bunVersion}\``,
      `Uptime: ${formatDuration(info.uptimeSeconds)} • RSS: ${formatBytes(info.rssBytes)}`,
    ].join("\n");

    const homeValue = [
      `Dir: \`${info.homeDir}\``,
      `History: ${formatNumber(info.historyCount)} entries`,
      `Tasks: ${formatNumber(info.activeTasks)} / ${formatNumber(info.maxTasks)}`,
    ].join("\n");

    const settingsLines = [
      `Model: \`${info.model}\``,
      `Effort: \`${info.effort}\``,
      `Prefix: \`${s?.command_prefix ?? prefix}\``,
    ];
    if (s?.compatible_base_url) {
      settingsLines.push(`Compatible URL: \`${s.compatible_base_url}\``);
    }
    if (s) {
      settingsLines.push(
        `Limits: USER ${formatNumber(s.user_char_limit)} • MEMORY ${formatNumber(s.memory_char_limit)} • Upload ${formatBytes(s.workspace_max_upload_bytes)}`,
      );
      settingsLines.push(
        `Scheduler: poll ${formatNumber(Math.round(s.task_poll_interval_ms / 1000))}s • min interval ${formatNumber(s.task_minimum_interval_minutes)}m`,
      );
    }

    const embed: CommandEmbed = {
      title: "System & Settings Info",
      color: defaultEmbedColor,
      fields: [
        { name: "System", value: runtimeValue, inline: false },
        { name: "Home & Storage", value: homeValue, inline: false },
        { name: "Settings", value: settingsLines.join("\n"), inline: false },
      ],
      footer: s
        ? `PID ${info.pid} • Schema v${s.schema_version}`
        : `PID ${info.pid}`,
    };

    return {
      handled: true,
      ignored: false,
      reply: [runtimeValue, homeValue, settingsLines.join("\n")].join("\n\n"),
      embed,
    };
  }

  if (name === "tasks") {
    const { tasks, maxTasks } = engine.getTasksInfo();
    if (tasks.length === 0) {
      return embedReply("Scheduled Tasks", "No scheduled tasks.", {
        footer: `0 / ${formatNumber(maxTasks)} tasks`,
      });
    }

    const sorted = [...tasks].sort(
      (a, b) => Date.parse(a.time_utc) - Date.parse(b.time_utc),
    );
    const maxDisplayed = 10;
    const shown = sorted.slice(0, maxDisplayed);
    const fields: CommandEmbedField[] = shown.map((task) => {
      const prompt =
        task.prompt.length > 160
          ? `${task.prompt.slice(0, 157)}...`
          : task.prompt;
      const kind = task.once ? "once" : "recurring";
      return {
        name: `${task.id} (${kind})`,
        value: `Next: \`${task.time_utc}\`\n${prompt}`,
        inline: false,
      };
    });

    const footer =
      sorted.length > maxDisplayed
        ? `Showing ${maxDisplayed} of ${formatNumber(sorted.length)} • Limit ${formatNumber(maxTasks)}`
        : `${formatNumber(sorted.length)} / ${formatNumber(maxTasks)} tasks`;

    return {
      handled: true,
      ignored: false,
      reply: sorted
        .map(
          (t) =>
            `${t.id} (${t.once ? "once" : "recurring"}) @ ${t.time_utc}: ${t.prompt}`,
        )
        .join("\n"),
      embed: {
        title: "Scheduled Tasks",
        color: defaultEmbedColor,
        fields,
        footer,
      },
    };
  }

  if (name === "archive") {
    try {
      const info = await engine.getContextInfo();
      const files = await collectHomeFiles(info.homeDir);
      const fileCount = Object.keys(files).length;
      if (fileCount === 0) {
        return embedReply(
          "Archive",
          "Ned home directory is empty; nothing to archive.",
        );
      }

      const archive = new Bun.Archive(files, { compress: "gzip" });
      const archiveBytes = await archive.bytes();
      if (archiveBytes.byteLength > info.maxArchiveBytes) {
        return embedReply(
          "Archive Too Large",
          `Archive is too large to send via Discord (${formatBytes(archiveBytes.byteLength)} > ${formatBytes(info.maxArchiveBytes)} limit).`,
        );
      }

      const stamp = new Date()
        .toISOString()
        .replace(/[:.]/g, "-")
        .replace(/Z$/, "Z");
      const filename = `ned-home-${stamp}.tar.gz`;

      return embedReply("Backup Archive", `Ready: \`${filename}\``, {
        fields: [
          { name: "Files", value: formatNumber(fileCount), inline: true },
          {
            name: "Size",
            value: formatBytes(archiveBytes.byteLength),
            inline: true,
          },
        ],
        reply: `Backup archive ready: \`${filename}\` (${fileCount} files, ${formatBytes(archiveBytes.byteLength)}).`,
        attachment: {
          filename,
          buffer: Buffer.from(archiveBytes),
        },
      });
    } catch (err) {
      return embedReply(
        "Archive Failed",
        `Failed to create archive: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  return embedReply("Unknown Command", `Unknown command: \`${prefix}${name}\``);
}

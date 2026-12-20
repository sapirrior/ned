import { lstat, mkdir, readdir, realpath, rm, stat } from "node:fs/promises";
import { isAbsolute, join, relative } from "node:path";
import type {
  ChannelLimits,
  CommandReply,
  OutboundFile,
  ParsedCommand,
  ReplyCard,
  ReplyCardField,
} from "../contracts/index.ts";
import type { TurnDispatcher } from "../engine/index.ts";
import { isValidEffort } from "../settings/index.ts";
import { formatBytes, formatDuration, formatNumber } from "../utils/index.ts";

function buildProgressBar(ratio: number, width = 12): string {
  const clamped = Math.max(0, Math.min(1, ratio));
  const filled = Math.round(clamped * width);
  return `${"█".repeat(filled)}${"░".repeat(width - filled)}`;
}

const maxCardDescriptionChars = 4000;
const archivePreFlightMultiplier = 4;

function cardReply(
  title: string,
  description: string,
  options: {
    fields?: readonly ReplyCardField[];
    footer?: string;
    text?: string;
    file?: OutboundFile & { readonly deleteAfterSend?: boolean };
  } = {},
): CommandReply {
  const cardDescription =
    description.length > maxCardDescriptionChars
      ? `${description.slice(0, maxCardDescriptionChars - 3)}...`
      : description;

  return {
    text: options.text ?? description,
    card: {
      title,
      description: cardDescription,
      fields: options.fields ?? [],
      ...(options.footer ? { footer: options.footer } : {}),
    },
    ...(options.file ? { file: options.file } : {}),
  };
}

function isInsideDir(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

interface HomeFileEntry {
  readonly relPath: string;
  readonly absPath: string;
  readonly size: number;
}

async function collectHomeFileEntries(rootDir: string): Promise<{
  readonly entries: readonly HomeFileEntry[];
  readonly rawTotalBytes: number;
}> {
  const realRoot = await realpath(rootDir);
  const entries: HomeFileEntry[] = [];
  let rawTotalBytes = 0;

  async function walk(currentDir: string, relPrefix: string): Promise<void> {
    const dirents = await readdir(currentDir, { withFileTypes: true });
    for (const dirent of dirents) {
      if (dirent.name.includes(".tmp-")) continue;
      if (
        !relPrefix &&
        (dirent.name === "tmp" ||
          dirent.name === ".approval_key" ||
          dirent.name === ".whatsapp_auth" ||
          dirent.name === "bin")
      ) {
        continue;
      }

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
        entries.push({ relPath, absPath, size: stats.size });
        rawTotalBytes += stats.size;
      }
    }
  }

  await walk(realRoot, "");
  return { entries, rawTotalBytes };
}

export async function runCommand(
  command: ParsedCommand,
  engine: TurnDispatcher,
  limits: ChannelLimits,
  prefix = "!",
): Promise<CommandReply | undefined> {
  const name = command.name.trim().toLowerCase();
  const arg = command.arg.trim();

  if (!name) {
    return engine.isBusy
      ? undefined
      : cardReply("Unknown Command", "No command specified.");
  }

  if (engine.isBusy && name !== "stop") {
    return undefined;
  }

  if (name === "stop") {
    if (!engine.isBusy) {
      return cardReply("Stop", "No active response is running.");
    }
    engine.abort("Stopped by user.");
    return cardReply("Stop", "Stopping active response.");
  }

  if (name === "clear") {
    try {
      await engine.resetChat();
      return cardReply("Transcript Cleared", "Transcript cleared.");
    } catch (err) {
      return cardReply(
        "Clear Failed",
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  if (name === "model") {
    if (!arg) {
      return cardReply("Model", `Current model: \`${engine.model}\``);
    }

    try {
      const updated = await engine.setModel(arg);
      return cardReply("Model Updated", `Model set to \`${updated.model}\`.`);
    } catch (err) {
      return cardReply(
        "Model Error",
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  if (name === "automodmodel") {
    if (!arg) {
      return cardReply(
        "Automod Model",
        `Current automod model: \`${engine.automodModel ?? "unconfigured"}\``,
      );
    }

    if (!engine.setAutomodModel) {
      return cardReply(
        "Automod Model Error",
        "Automod model configuration is unavailable.",
      );
    }

    try {
      const updated = await engine.setAutomodModel(arg);
      return cardReply(
        "Automod Model Updated",
        `Automod model set to \`${updated.model}\`.`,
      );
    } catch (err) {
      return cardReply(
        "Automod Model Error",
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  if (name === "effort") {
    if (!arg) {
      return cardReply("Effort", `Current effort: \`${engine.effort}\``);
    }

    const normalized = arg.toLowerCase();
    if (!isValidEffort(normalized)) {
      return cardReply(
        "Invalid Effort",
        "Valid values: `provider-default`, `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`.",
        {
          text: "Invalid effort. Valid values: `provider-default`, `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`.",
        },
      );
    }

    await engine.setEffort(normalized);
    return cardReply("Effort Updated", `Effort set to \`${normalized}\`.`);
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

    const card: ReplyCard = {
      title: "Context",
      description: `\`${info.model}\`\n${windowSummary}`,
      fields: [
        { name: "Active Thread", value: threadValue, inline: true },
        { name: "Thread Tokens", value: tokensValue, inline: true },
      ],
      footer: `Auto-compacts at 75% • Memory: ${formatNumber(info.memoryCount)} entries`,
    };

    const replyLines = [
      `Model: \`${info.model}\``,
      `Context Window: ${windowSummary}`,
      `Active Thread: ${threadValue.replace("\n", " | ")}`,
      `Thread Tokens: ${tokensValue.replace("\n", " | ")}`,
      card.footer ?? "",
    ].filter(Boolean);

    return {
      text: replyLines.join("\n"),
      card,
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
      `Memory: ${formatNumber(info.memoryCount)} entries`,
    ].join("\n");

    const settingsLines = [
      `Model: \`${info.model}\``,
      ...(s ? [`Automod Model: \`${s.automod_model}\``] : []),
      `Effort: \`${info.effort}\``,
      `Prefix: \`${prefix}\``,
    ];
    if (s?.compatible_base_url) {
      settingsLines.push(`Compatible URL: \`${s.compatible_base_url}\``);
    }
    if (s) {
      settingsLines.push(
        `Limits: Upload ${formatBytes(s.workspace_max_upload_bytes)}`,
      );
    }

    const card: ReplyCard = {
      title: "System & Settings Info",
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
      text: [runtimeValue, homeValue, settingsLines.join("\n")].join("\n\n"),
      card,
    };
  }

  if (name === "archive") {
    try {
      const info = await engine.getContextInfo();
      const { entries, rawTotalBytes } = await collectHomeFileEntries(
        info.homeDir,
      );
      if (entries.length === 0) {
        return cardReply(
          "Archive",
          "Ned home directory is empty; nothing to archive.",
        );
      }

      const capBytes = limits.maxFileBytes;
      if (rawTotalBytes > capBytes * archivePreFlightMultiplier) {
        return cardReply(
          "Archive Too Large",
          `Home contents are too large to archive (${formatBytes(rawTotalBytes)} raw > ${formatBytes(capBytes)} compressed limit).`,
        );
      }

      const tmpDir = join(info.homeDir, "tmp");
      await mkdir(tmpDir, { recursive: true, mode: 0o700 });

      const stamp = new Date()
        .toISOString()
        .replace(/[:.]/g, "-")
        .replace(/Z$/, "Z");
      const filename = `ned-home-${stamp}.tar.gz`;
      const tempPath = join(
        tmpDir,
        `ned-home-${stamp}-${crypto.randomUUID()}.tar.gz`,
      );

      const fileEntries = await Promise.all(
        entries.map(
          async (entry) =>
            [entry.relPath, await Bun.file(entry.absPath).bytes()] as const,
        ),
      );
      const fileMap: Record<string, Uint8Array> =
        Object.fromEntries(fileEntries);

      try {
        await Bun.Archive.write(tempPath, fileMap, { compress: "gzip" });
        const archiveStat = await stat(tempPath);
        if (archiveStat.size > capBytes) {
          await rm(tempPath, { force: true }).catch(() => {});
          return cardReply(
            "Archive Too Large",
            `Archive is too large to send (${formatBytes(archiveStat.size)} > ${formatBytes(capBytes)} limit).`,
          );
        }

        return cardReply("Backup Archive", `Ready: \`${filename}\``, {
          fields: [
            {
              name: "Files",
              value: formatNumber(entries.length),
              inline: true,
            },
            {
              name: "Size",
              value: formatBytes(archiveStat.size),
              inline: true,
            },
          ],
          text: `Backup archive ready: \`${filename}\` (${entries.length} files, ${formatBytes(archiveStat.size)}).`,
          file: {
            filePath: tempPath,
            filename,
            bytes: archiveStat.size,
            deleteAfterSend: true,
          },
        });
      } catch (err) {
        await rm(tempPath, { force: true }).catch(() => {});
        throw err;
      }
    } catch (err) {
      return cardReply(
        "Archive Failed",
        `Failed to create archive: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  return cardReply("Unknown Command", `Unknown command: \`${prefix}${name}\``);
}

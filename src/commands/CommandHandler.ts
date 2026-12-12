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
import { readAllMemories, resolveMemoryFilePath } from "../tools/index.ts";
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

  if (engine.isBusy && name !== "stop" && name !== "stopworkers") {
    return undefined;
  }

  if (name === "stopworkers") {
    const stoppedCount = engine.stopWorkers ? await engine.stopWorkers() : 0;
    if (stoppedCount === 0) {
      return cardReply("Stop Workers", "No background workers are running.");
    }
    return cardReply(
      "Stop Workers",
      `Stopped ${formatNumber(stoppedCount)} running worker(s).`,
    );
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

  if (name === "soul") {
    const homeDir = engine.getHomeDir();
    if (!arg) {
      const memories = await readAllMemories(homeDir);
      const soul = memories.soul;
      if (!soul.trim()) {
        return cardReply("SOUL.md", "(SOUL.md is empty)");
      }
      const footer =
        soul.length > maxCardDescriptionChars
          ? `Showing ${formatNumber(maxCardDescriptionChars - 3)} / ${formatNumber(soul.length)} chars`
          : `${formatNumber(soul.length)} chars`;
      return cardReply("SOUL.md", soul, { footer });
    }

    const soulPath = resolveMemoryFilePath(homeDir, "soul");
    await Bun.write(soulPath, arg);
    return cardReply(
      "SOUL.md Updated",
      `Updated \`SOUL.md\` (${formatNumber(arg.length)} chars).`,
      { text: `Updated SOUL.md (${arg.length} chars).` },
    );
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

  if (name === "mediamodel") {
    if (!arg) {
      return cardReply(
        "Media Model",
        `Current media model: \`${engine.mediaModel}\``,
      );
    }

    try {
      const updated = await engine.setMediaModel(arg);
      return cardReply(
        "Media Model Updated",
        `Media model set to \`${updated.model}\`.`,
      );
    } catch (err) {
      return cardReply(
        "Media Model Error",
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
    const memoriesValue = `SOUL: ${formatNumber(info.soulChars)}\nUSER: ${formatNumber(info.userChars)}/${formatNumber(info.userLimit)}\nMEMORY: ${formatNumber(info.memoryChars)}/${formatNumber(info.memoryLimit)}`;

    const card: ReplyCard = {
      title: "Context",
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
      `History: ${formatNumber(info.historyCount)} entries`,
      `Tasks: ${formatNumber(info.activeTasks)} / ${formatNumber(info.maxTasks)}`,
    ].join("\n");

    const settingsLines = [
      `Model: \`${info.model}\``,
      ...(s ? [`Media Model: \`${s.media_model}\``] : []),
      ...(s ? [`Automod Model: \`${s.automod_model}\``] : []),
      `Effort: \`${info.effort}\``,
      `Prefix: \`${prefix}\``,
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

  if (name === "tasks") {
    const { tasks, maxTasks } = engine.getTasksInfo();
    if (tasks.length === 0) {
      return cardReply("Scheduled Tasks", "No scheduled tasks.", {
        footer: `0 / ${formatNumber(maxTasks)} tasks`,
      });
    }

    const sorted = [...tasks].sort(
      (a, b) => Date.parse(a.time_utc) - Date.parse(b.time_utc),
    );
    const maxDisplayed = 10;
    const shown = sorted.slice(0, maxDisplayed);
    const describeTaskKind = (task: (typeof sorted)[number]): string => {
      const kind = task.cron
        ? `cron \`${task.cron}\` (${task.time_zone ?? "UTC"})`
        : task.once
          ? "once"
          : "interval";
      return task.enabled ? kind : `${kind} • paused`;
    };

    const fields: ReplyCardField[] = shown.map((task) => {
      const prompt =
        task.prompt.length > 160
          ? `${task.prompt.slice(0, 157)}...`
          : task.prompt;
      const label = task.title ? `${task.title} (\`${task.id}\`)` : task.id;
      const lines = [`Next: \`${task.time_utc}\``];
      const statsParts: string[] = [];
      if (task.run_count !== undefined && task.run_count > 0) {
        statsParts.push(`Runs: ${formatNumber(task.run_count)}`);
      }
      if (task.last_run_utc) {
        statsParts.push(`Last: \`${task.last_run_utc}\``);
      }
      if (statsParts.length > 0) {
        lines.push(statsParts.join(" • "));
      }
      if (task.last_error) {
        const errText =
          task.last_error.length > 100
            ? `${task.last_error.slice(0, 97)}...`
            : task.last_error;
        lines.push(`Error: ${errText}`);
      }
      lines.push(prompt);
      return {
        name: `${label} (${describeTaskKind(task)})`,
        value: lines.join("\n"),
        inline: false,
      };
    });

    const footer =
      sorted.length > maxDisplayed
        ? `Showing ${maxDisplayed} of ${formatNumber(sorted.length)} • Limit ${formatNumber(maxTasks)}`
        : `${formatNumber(sorted.length)} / ${formatNumber(maxTasks)} tasks`;

    return {
      text: sorted
        .map((t) => {
          const head = t.title ? `${t.title} (${t.id})` : t.id;
          const runs = t.run_count ? ` [runs=${t.run_count}]` : "";
          const last = t.last_run_utc ? ` [last=${t.last_run_utc}]` : "";
          const err = t.last_error ? ` [err=${t.last_error}]` : "";
          return `${head} (${describeTaskKind(t)}) @ ${t.time_utc}${runs}${last}${err}: ${t.prompt}`;
        })
        .join("\n"),
      card: {
        title: "Scheduled Tasks",
        fields,
        footer,
      },
    };
  }

  if (name === "workers") {
    const { workers, maxWorkers, maxActiveWorkers } = engine.getWorkersInfo();
    const activeCount = workers.filter((w) => w.status === "running").length;

    if (workers.length === 0) {
      return cardReply("Background Workers", "No background workers.", {
        footer: `0/${formatNumber(maxActiveWorkers)} active • 0/${formatNumber(maxWorkers)} stored`,
      });
    }

    const maxDisplayed = 10;
    const shown = workers.slice(0, maxDisplayed);
    const fields: ReplyCardField[] = shown.map((worker) => {
      const promptPreview =
        worker.prompt.length > 140
          ? `${worker.prompt.slice(0, 137)}...`
          : worker.prompt;
      const lines = [
        `Status: **${worker.status}** • Turns: ${formatNumber(worker.turn_count)} • Updated: \`${worker.updated_at_utc}\``,
      ];
      if (worker.last_error) {
        const errText =
          worker.last_error.length > 100
            ? `${worker.last_error.slice(0, 97)}...`
            : worker.last_error;
        lines.push(`Error: ${errText}`);
      }
      lines.push(promptPreview);
      return {
        name: `${worker.title} (\`${worker.id}\`)`,
        value: lines.join("\n"),
        inline: false,
      };
    });

    const footer =
      workers.length > maxDisplayed
        ? `Showing ${maxDisplayed} of ${formatNumber(workers.length)} • ${formatNumber(activeCount)}/${formatNumber(maxActiveWorkers)} active • ${formatNumber(workers.length)}/${formatNumber(maxWorkers)} stored`
        : `${formatNumber(activeCount)}/${formatNumber(maxActiveWorkers)} active • ${formatNumber(workers.length)}/${formatNumber(maxWorkers)} stored`;

    return {
      text: workers
        .map(
          (w) =>
            `${w.title} (${w.id}) [${w.status}] turns=${w.turn_count} updated=${w.updated_at_utc}`,
        )
        .join("\n"),
      card: {
        title: "Background Workers",
        fields,
        footer,
      },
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

      const capBytes = Math.min(info.maxArchiveBytes, limits.maxFileBytes);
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

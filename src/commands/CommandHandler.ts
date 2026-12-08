import { lstat, readdir, readFile, realpath } from "node:fs/promises";
import { isAbsolute, join, relative } from "node:path";
import { defaultCommandPrefix } from "../constants/index.ts";
import type { TurnDispatcher } from "../engine/index.ts";
import { isValidEffort } from "../settings/index.ts";
import { readAllMemories, resolveMemoryFilePath } from "../tools/index.ts";

export interface CommandAttachment {
  readonly filename: string;
  readonly buffer: Buffer;
}

export interface CommandResult {
  readonly handled: boolean;
  readonly ignored: boolean;
  readonly reply: string;
  readonly attachment?: CommandAttachment;
}

export function isCommandMessage(
  content: string,
  prefix: string = defaultCommandPrefix,
): boolean {
  return content.trimStart().startsWith(prefix);
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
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

  if (name === "reset") {
    try {
      await engine.resetChat();
      return { handled: true, ignored: false, reply: "Transcript reset." };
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
        ? ` | ${info.usage.reasoningTokens} reasoning`
        : "";
    const lines = [
      `**Model:** \`${info.model}\` | **Effort:** \`${info.effort}\` | **State:** ${info.isBusy ? "busy" : "idle"}`,
      `**Thread (\`main\`):** ${info.turnCount} turns | ${info.userMessages} user | ${info.assistantMessages} assistant | ${info.toolCalls} tool calls | ${info.totalMessages} messages`,
      `**Tokens (active thread):** ${info.usage.totalTokens} total (${info.usage.promptTokens} in / ${info.usage.completionTokens} out${reasoning})`,
      `**Memories:** SOUL ${info.soulChars} chars | USER ${info.userChars}/${info.userLimit} | MEMORY ${info.memoryChars}/${info.memoryLimit}`,
      `**History:** ${info.historyCount} entries | **Scheduled Tasks:** ${info.activeTasks}/${info.maxTasks}`,
      `**Home:** \`${info.homeDir}\``,
    ];
    return {
      handled: true,
      ignored: false,
      reply: lines.join("\n"),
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

import { defaultCommandPrefix } from "../constants/index.ts";
import type { TurnDispatcher } from "../engine/index.ts";
import { isValidEffort } from "../settings/index.ts";
import { readAllMemories, resolveMemoryFilePath } from "../tools/index.ts";

export interface CommandResult {
  readonly handled: boolean;
  readonly ignored: boolean;
  readonly reply: string;
}

export function isCommandMessage(
  content: string,
  prefix: string = defaultCommandPrefix,
): boolean {
  return content.trimStart().startsWith(prefix);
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
        ? ` | **Reasoning:** ${info.usage.reasoningTokens}`
        : "";
    const lines = [
      `**Model:** \`${info.model}\` | **Effort:** \`${info.effort}\``,
      `**Context:** ${info.userMessages} user | ${info.assistantMessages} assistant | ${info.toolCalls} tool calls | ${info.totalMessages} total`,
      `**Tokens (active thread):** ${info.usage.totalTokens} total (${info.usage.promptTokens} in / ${info.usage.completionTokens} out)${reasoning}`,
    ];
    return {
      handled: true,
      ignored: false,
      reply: lines.join("\n"),
    };
  }

  return {
    handled: true,
    ignored: false,
    reply: `Unknown command: \`${prefix}${name}\``,
  };
}

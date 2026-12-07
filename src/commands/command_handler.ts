import { command_prefix } from "../constants/index.ts";
import type { ned_engine } from "../engine/index.ts";
import { is_valid_effort } from "../settings/index.ts";
import { read_all_memories, resolve_memory_file_path } from "../tools/index.ts";

export interface command_result {
  readonly handled: boolean;
  readonly ignored: boolean;
  readonly reply: string;
}

export function is_command_message(content: string): boolean {
  return content.trimStart().startsWith(command_prefix);
}

export async function handle_command(
  raw_content: string,
  engine: ned_engine,
): Promise<command_result> {
  const trimmed = raw_content.trim();
  if (!trimmed.startsWith(command_prefix)) {
    return { handled: false, ignored: false, reply: "" };
  }

  const body = trimmed.slice(command_prefix.length).trim();
  if (!body) {
    return engine.is_busy
      ? { handled: true, ignored: true, reply: "" }
      : { handled: true, ignored: false, reply: "Unknown command." };
  }

  const first_space = body.search(/\s/);
  const name = (
    first_space === -1 ? body : body.slice(0, first_space)
  ).toLowerCase();
  const arg = first_space === -1 ? "" : body.slice(first_space + 1).trim();

  if (engine.is_busy && name !== "stop") {
    return { handled: true, ignored: true, reply: "" };
  }

  if (name === "stop") {
    if (!engine.is_busy) {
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
      await engine.reset_chat();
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
    const home_dir = engine.get_home_dir();
    if (!arg) {
      const memories = await read_all_memories(home_dir);
      return {
        handled: true,
        ignored: false,
        reply: memories.soul.trim() ? memories.soul : "(SOUL.md is empty)",
      };
    }

    const soul_path = resolve_memory_file_path(home_dir, "soul");
    await Bun.write(soul_path, arg);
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
      const updated = await engine.set_model(arg);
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
    if (!is_valid_effort(normalized)) {
      return {
        handled: true,
        ignored: false,
        reply:
          "Invalid effort. Valid values: `provider-default`, `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`.",
      };
    }

    await engine.set_effort(normalized);
    return {
      handled: true,
      ignored: false,
      reply: `Effort set to \`${normalized}\`.`,
    };
  }

  if (name === "context") {
    const info = await engine.get_context_info();
    const reasoning =
      info.usage.reasoningTokens !== undefined && info.usage.reasoningTokens > 0
        ? ` | **Reasoning:** ${info.usage.reasoningTokens}`
        : "";
    const lines = [
      `**Model:** \`${info.model}\` | **Effort:** \`${info.effort}\``,
      `**Context:** ${info.user_messages} user | ${info.assistant_messages} assistant | ${info.tool_calls} tool calls | ${info.total_messages} total`,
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
    reply: `Unknown command: \`${command_prefix}${name}\``,
  };
}

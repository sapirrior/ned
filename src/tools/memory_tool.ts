import type { AgentTool, ToolExecutionContext } from "@amaranthic/hernex";
import { z } from "zod";
import {
  default_home_dir,
  memory_char_limit,
  user_char_limit,
} from "../constants/index.ts";

export type memory_target = "memory" | "user";

export interface memory_snapshot {
  readonly soul: string;
  readonly user: string;
  readonly memory: string;
}

export interface memory_tool_options {
  readonly home_dir?: string;
  readonly memory_limit?: number;
  readonly user_limit?: number;
}

export interface memory_diff_summary {
  readonly changed: boolean;
  readonly lines_added: number;
  readonly lines_removed: number;
  readonly diff: string;
}

export interface memory_tool_output {
  readonly ok: boolean;
  readonly action: "read" | "append" | "replace" | "overwrite";
  readonly target: memory_target;
  readonly changed: boolean;
  readonly char_count: number;
  readonly char_limit: number;
  readonly remaining_chars: number;
  readonly content?: string;
  readonly diff?: string;
  readonly lines_added?: number;
  readonly lines_removed?: number;
  readonly error?: string;
}

export const memory_tool_input_schema = z.object({
  action: z.enum(["read", "append", "replace", "overwrite"]),
  target: z.enum(["memory", "user"]),
  content: z
    .string()
    .optional()
    .describe("Content for append or overwrite actions."),
  old_text: z
    .string()
    .optional()
    .describe("Exact unique substring to replace when action is replace."),
  new_text: z
    .string()
    .optional()
    .describe("Replacement substring when action is replace."),
});

export type memory_tool_input = z.infer<typeof memory_tool_input_schema>;

const memory_file_names = {
  soul: "SOUL.md",
  user: "USER.md",
  memory: "MEMORY.md",
} as const;

export function resolve_memory_file_path(
  home_dir: string,
  kind: keyof typeof memory_file_names,
): string {
  const base = home_dir.replace(/\/+$/, "");
  return `${base}/memories/${memory_file_names[kind]}`;
}

async function read_file_or_empty(file_path: string): Promise<string> {
  const file = Bun.file(file_path);
  if (!(await file.exists())) return "";
  return await file.text();
}

export async function ensure_memory_files(
  home_dir: string = default_home_dir,
): Promise<void> {
  const kinds: readonly (keyof typeof memory_file_names)[] = [
    "soul",
    "user",
    "memory",
  ];
  for (const kind of kinds) {
    const file_path = resolve_memory_file_path(home_dir, kind);
    const file = Bun.file(file_path);
    if (!(await file.exists())) {
      await Bun.write(file_path, "");
    }
  }
}

export async function read_all_memories(
  home_dir: string = default_home_dir,
): Promise<memory_snapshot> {
  const [soul, user, memory] = await Promise.all([
    read_file_or_empty(resolve_memory_file_path(home_dir, "soul")),
    read_file_or_empty(resolve_memory_file_path(home_dir, "user")),
    read_file_or_empty(resolve_memory_file_path(home_dir, "memory")),
  ]);
  return { soul, user, memory };
}

export function compute_line_diff(
  before: string,
  after: string,
): memory_diff_summary {
  if (before === after) {
    return {
      changed: false,
      lines_added: 0,
      lines_removed: 0,
      diff: "",
    };
  }

  const old_lines = before.length === 0 ? [] : before.split("\n");
  const new_lines = after.length === 0 ? [] : after.split("\n");
  const m = old_lines.length;
  const n = new_lines.length;

  const dp: number[][] = Array.from({ length: m + 1 }, () =>
    Array<number>(n + 1).fill(0),
  );

  for (let i = m - 1; i >= 0; i--) {
    const row = dp[i]!;
    const next_row = dp[i + 1]!;
    for (let j = n - 1; j >= 0; j--) {
      if (old_lines[i] === new_lines[j]) {
        row[j] = (next_row[j + 1] ?? 0) + 1;
      } else {
        row[j] = Math.max(next_row[j] ?? 0, row[j + 1] ?? 0);
      }
    }
  }

  const diff_lines: string[] = [];
  let lines_added = 0;
  let lines_removed = 0;
  let i = 0;
  let j = 0;

  while (i < m && j < n) {
    if (old_lines[i] === new_lines[j]) {
      diff_lines.push(`  ${old_lines[i]}`);
      i++;
      j++;
    } else if ((dp[i + 1]?.[j] ?? 0) >= (dp[i]?.[j + 1] ?? 0)) {
      diff_lines.push(`- ${old_lines[i]}`);
      lines_removed++;
      i++;
    } else {
      diff_lines.push(`+ ${new_lines[j]}`);
      lines_added++;
      j++;
    }
  }

  while (i < m) {
    diff_lines.push(`- ${old_lines[i]}`);
    lines_removed++;
    i++;
  }

  while (j < n) {
    diff_lines.push(`+ ${new_lines[j]}`);
    lines_added++;
    j++;
  }

  return {
    changed: true,
    lines_added,
    lines_removed,
    diff: diff_lines.join("\n"),
  };
}

function count_occurrences(haystack: string, needle: string): number {
  let count = 0;
  let idx = 0;
  while (true) {
    const found = haystack.indexOf(needle, idx);
    if (found === -1) break;
    count++;
    idx = found + needle.length;
  }
  return count;
}

export function create_memory_tool(
  options: memory_tool_options = {},
): AgentTool<typeof memory_tool_input_schema, memory_tool_output> {
  const home_dir = options.home_dir ?? default_home_dir;
  const limits: Record<memory_target, number> = {
    memory: options.memory_limit ?? memory_char_limit,
    user: options.user_limit ?? user_char_limit,
  };

  return {
    name: "memory",
    description:
      "Read or update persistent markdown memory files ('memory' for MEMORY.md, 'user' for USER.md). " +
      "Supports read, append, replace (unique substring), and overwrite (compacting). " +
      "Writes enforce strict character limits and return line diffs.",
    inputSchema: memory_tool_input_schema,

    async execute(
      parameters: memory_tool_input,
      _context: ToolExecutionContext,
    ): Promise<memory_tool_output> {
      const { action, target } = parameters;
      const char_limit = limits[target];
      const file_path = resolve_memory_file_path(home_dir, target);
      const current_content = await read_file_or_empty(file_path);

      if (action === "read") {
        return {
          ok: true,
          action,
          target,
          changed: false,
          char_count: current_content.length,
          char_limit,
          remaining_chars: Math.max(0, char_limit - current_content.length),
          content: current_content,
        };
      }

      let next_content: string;

      if (action === "append") {
        const addition = parameters.content ?? "";
        if (!addition) {
          return {
            ok: false,
            action,
            target,
            changed: false,
            char_count: current_content.length,
            char_limit,
            remaining_chars: Math.max(0, char_limit - current_content.length),
            error: "append requires non-empty content.",
          };
        }
        next_content =
          current_content.length === 0
            ? addition
            : current_content.endsWith("\n")
              ? `${current_content}${addition}`
              : `${current_content}\n${addition}`;
      } else if (action === "replace") {
        const old_text = parameters.old_text ?? "";
        const new_text = parameters.new_text ?? "";
        if (!old_text) {
          return {
            ok: false,
            action,
            target,
            changed: false,
            char_count: current_content.length,
            char_limit,
            remaining_chars: Math.max(0, char_limit - current_content.length),
            error: "replace requires non-empty old_text.",
          };
        }
        const matches = count_occurrences(current_content, old_text);
        if (matches === 0) {
          return {
            ok: false,
            action,
            target,
            changed: false,
            char_count: current_content.length,
            char_limit,
            remaining_chars: Math.max(0, char_limit - current_content.length),
            error: "old_text was not found in target memory file.",
          };
        }
        if (matches > 1) {
          return {
            ok: false,
            action,
            target,
            changed: false,
            char_count: current_content.length,
            char_limit,
            remaining_chars: Math.max(0, char_limit - current_content.length),
            error: `old_text matched ${matches} times; provide more context so it matches uniquely.`,
          };
        }
        next_content = current_content.replace(old_text, () => new_text);
      } else {
        if (parameters.content === undefined) {
          return {
            ok: false,
            action,
            target,
            changed: false,
            char_count: current_content.length,
            char_limit,
            remaining_chars: Math.max(0, char_limit - current_content.length),
            error: "overwrite requires content.",
          };
        }
        next_content = parameters.content;
      }

      if (next_content.length > char_limit) {
        const over_by = next_content.length - char_limit;
        return {
          ok: false,
          action,
          target,
          changed: false,
          char_count: next_content.length,
          char_limit,
          remaining_chars: 0,
          error: `Character limit exceeded (${next_content.length}/${char_limit}, over by ${over_by} chars). Shorten or compact before writing.`,
        };
      }

      const diff_result = compute_line_diff(current_content, next_content);
      if (!diff_result.changed) {
        return {
          ok: true,
          action,
          target,
          changed: false,
          char_count: current_content.length,
          char_limit,
          remaining_chars: char_limit - current_content.length,
          diff: "",
          lines_added: 0,
          lines_removed: 0,
        };
      }

      await Bun.write(file_path, next_content);

      return {
        ok: true,
        action,
        target,
        changed: true,
        char_count: next_content.length,
        char_limit,
        remaining_chars: char_limit - next_content.length,
        diff: diff_result.diff,
        lines_added: diff_result.lines_added,
        lines_removed: diff_result.lines_removed,
      };
    },
  };
}

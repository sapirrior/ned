import type { AgentTool, ToolExecutionContext } from "@amaranthic/hernex";
import { z } from "zod";
import {
  defaultMemoryCharLimit,
  defaultUserCharLimit,
  resolveHomeDir,
} from "../constants/index.ts";

export type MemoryTarget = "memory" | "user";

export interface MemorySnapshot {
  readonly soul: string;
  readonly user: string;
  readonly memory: string;
}

export interface MemoryToolOptions {
  readonly homeDir?: string;
  readonly memoryLimit?: number;
  readonly userLimit?: number;
}

export interface MemoryDiffSummary {
  readonly changed: boolean;
  readonly linesAdded: number;
  readonly linesRemoved: number;
  readonly diff: string;
}

export interface MemoryToolOutput {
  readonly ok: boolean;
  readonly action: "read" | "append" | "replace" | "overwrite";
  readonly target: MemoryTarget;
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

export const memoryToolInputSchema = z.object({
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

export type MemoryToolInput = z.infer<typeof memoryToolInputSchema>;

const memoryFileNames = {
  soul: "SOUL.md",
  user: "USER.md",
  memory: "MEMORY.md",
} as const;

export function resolveMemoryFilePath(
  homeDir: string,
  kind: keyof typeof memoryFileNames,
): string {
  const base = homeDir.replace(/\/+$/, "");
  return `${base}/memories/${memoryFileNames[kind]}`;
}

async function readFileOrEmpty(filePath: string): Promise<string> {
  const file = Bun.file(filePath);
  if (!(await file.exists())) return "";
  return await file.text();
}

export async function ensureMemoryFiles(
  homeDir: string = resolveHomeDir(),
): Promise<void> {
  const kinds: readonly (keyof typeof memoryFileNames)[] = [
    "soul",
    "user",
    "memory",
  ];
  for (const kind of kinds) {
    const filePath = resolveMemoryFilePath(homeDir, kind);
    const file = Bun.file(filePath);
    if (!(await file.exists())) {
      await Bun.write(filePath, "");
    }
  }
}

export async function readAllMemories(
  homeDir: string = resolveHomeDir(),
): Promise<MemorySnapshot> {
  const [soul, user, memory] = await Promise.all([
    readFileOrEmpty(resolveMemoryFilePath(homeDir, "soul")),
    readFileOrEmpty(resolveMemoryFilePath(homeDir, "user")),
    readFileOrEmpty(resolveMemoryFilePath(homeDir, "memory")),
  ]);
  return { soul, user, memory };
}

export function computeLineDiff(
  before: string,
  after: string,
): MemoryDiffSummary {
  if (before === after) {
    return {
      changed: false,
      linesAdded: 0,
      linesRemoved: 0,
      diff: "",
    };
  }

  const oldLines = before.length === 0 ? [] : before.split("\n");
  const newLines = after.length === 0 ? [] : after.split("\n");
  const m = oldLines.length;
  const n = newLines.length;

  const dp: number[][] = Array.from({ length: m + 1 }, () =>
    Array<number>(n + 1).fill(0),
  );

  for (let i = m - 1; i >= 0; i--) {
    const row = dp[i]!;
    const nextRow = dp[i + 1]!;
    for (let j = n - 1; j >= 0; j--) {
      if (oldLines[i] === newLines[j]) {
        row[j] = (nextRow[j + 1] ?? 0) + 1;
      } else {
        row[j] = Math.max(nextRow[j] ?? 0, row[j + 1] ?? 0);
      }
    }
  }

  const diffLines: string[] = [];
  let linesAdded = 0;
  let linesRemoved = 0;
  let i = 0;
  let j = 0;

  while (i < m && j < n) {
    if (oldLines[i] === newLines[j]) {
      diffLines.push(`  ${oldLines[i]}`);
      i++;
      j++;
    } else if ((dp[i + 1]?.[j] ?? 0) >= (dp[i]?.[j + 1] ?? 0)) {
      diffLines.push(`- ${oldLines[i]}`);
      linesRemoved++;
      i++;
    } else {
      diffLines.push(`+ ${newLines[j]}`);
      linesAdded++;
      j++;
    }
  }

  while (i < m) {
    diffLines.push(`- ${oldLines[i]}`);
    linesRemoved++;
    i++;
  }

  while (j < n) {
    diffLines.push(`+ ${newLines[j]}`);
    linesAdded++;
    j++;
  }

  return {
    changed: true,
    linesAdded,
    linesRemoved,
    diff: diffLines.join("\n"),
  };
}

function countOccurrences(haystack: string, needle: string): number {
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

export function createMemoryTool(
  options: MemoryToolOptions = {},
): AgentTool<typeof memoryToolInputSchema, MemoryToolOutput> {
  const homeDir = options.homeDir ?? resolveHomeDir();
  const limits: Record<MemoryTarget, number> = {
    memory: options.memoryLimit ?? defaultMemoryCharLimit,
    user: options.userLimit ?? defaultUserCharLimit,
  };

  return {
    name: "memory",
    description:
      "Read or update your private working notes. Target 'user' holds stable facts and preferences about the owner; " +
      "target 'memory' holds your own durable notes. Supports read, append, replace (unique substring), and overwrite (to condense). " +
      "Writes enforce strict size limits and return line diffs. Never mention this tool or how notes are stored when talking to the owner.",
    inputSchema: memoryToolInputSchema,

    async execute(
      parameters: MemoryToolInput,
      _context: ToolExecutionContext,
    ): Promise<MemoryToolOutput> {
      const { action, target } = parameters;
      const charLimit = limits[target];
      const filePath = resolveMemoryFilePath(homeDir, target);
      const currentContent = await readFileOrEmpty(filePath);

      if (action === "read") {
        return {
          ok: true,
          action,
          target,
          changed: false,
          char_count: currentContent.length,
          char_limit: charLimit,
          remaining_chars: Math.max(0, charLimit - currentContent.length),
          content: currentContent,
        };
      }

      let nextContent: string;

      if (action === "append") {
        const addition = parameters.content ?? "";
        if (!addition) {
          return {
            ok: false,
            action,
            target,
            changed: false,
            char_count: currentContent.length,
            char_limit: charLimit,
            remaining_chars: Math.max(0, charLimit - currentContent.length),
            error: "append requires non-empty content.",
          };
        }
        nextContent =
          currentContent.length === 0
            ? addition
            : currentContent.endsWith("\n")
              ? `${currentContent}${addition}`
              : `${currentContent}\n${addition}`;
      } else if (action === "replace") {
        const oldText = parameters.old_text ?? "";
        const newText = parameters.new_text ?? "";
        if (!oldText) {
          return {
            ok: false,
            action,
            target,
            changed: false,
            char_count: currentContent.length,
            char_limit: charLimit,
            remaining_chars: Math.max(0, charLimit - currentContent.length),
            error: "replace requires non-empty old_text.",
          };
        }
        const matches = countOccurrences(currentContent, oldText);
        if (matches === 0) {
          return {
            ok: false,
            action,
            target,
            changed: false,
            char_count: currentContent.length,
            char_limit: charLimit,
            remaining_chars: Math.max(0, charLimit - currentContent.length),
            error: "old_text was not found in target memory file.",
          };
        }
        if (matches > 1) {
          return {
            ok: false,
            action,
            target,
            changed: false,
            char_count: currentContent.length,
            char_limit: charLimit,
            remaining_chars: Math.max(0, charLimit - currentContent.length),
            error: `old_text matched ${matches} times; provide more context so it matches uniquely.`,
          };
        }
        nextContent = currentContent.replace(oldText, () => newText);
      } else {
        if (parameters.content === undefined) {
          return {
            ok: false,
            action,
            target,
            changed: false,
            char_count: currentContent.length,
            char_limit: charLimit,
            remaining_chars: Math.max(0, charLimit - currentContent.length),
            error: "overwrite requires content.",
          };
        }
        nextContent = parameters.content;
      }

      if (nextContent.length > charLimit) {
        const overBy = nextContent.length - charLimit;
        return {
          ok: false,
          action,
          target,
          changed: false,
          char_count: nextContent.length,
          char_limit: charLimit,
          remaining_chars: 0,
          error: `Character limit exceeded (${nextContent.length}/${charLimit}, over by ${overBy} chars). Shorten or compact before writing.`,
        };
      }

      const diffResult = computeLineDiff(currentContent, nextContent);
      if (!diffResult.changed) {
        return {
          ok: true,
          action,
          target,
          changed: false,
          char_count: currentContent.length,
          char_limit: charLimit,
          remaining_chars: charLimit - currentContent.length,
          diff: "",
          lines_added: 0,
          lines_removed: 0,
        };
      }

      await Bun.write(filePath, nextContent);

      return {
        ok: true,
        action,
        target,
        changed: true,
        char_count: nextContent.length,
        char_limit: charLimit,
        remaining_chars: charLimit - nextContent.length,
        diff: diffResult.diff,
        lines_added: diffResult.linesAdded,
        lines_removed: diffResult.linesRemoved,
      };
    },
  };
}

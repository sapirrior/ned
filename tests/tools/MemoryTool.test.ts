import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolExecutionContext } from "@amaranthic/hernex";
import {
  createMemoryTool,
  ensureMemoryFile,
  readMemory,
  resolveMemoryFilePath,
} from "../../src/tools/index.ts";

const tempDirs: string[] = [];

const dummyContext = {
  threadId: "main",
  turnIndex: 1,
  stepIndex: 0,
  toolCallId: "call-1",
  abortSignal: new AbortController().signal,
} as unknown as ToolExecutionContext;

function makeTempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), "ned-memory-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("MemoryTool", () => {
  test("stores MEMORY.md directly under homeDir", async () => {
    const homeDir = makeTempHome();
    const expectedPath = join(homeDir, "MEMORY.md");
    expect(resolveMemoryFilePath(homeDir)).toBe(expectedPath);

    await ensureMemoryFile(homeDir);
    expect(await Bun.file(expectedPath).exists()).toBe(true);
    expect(await readMemory(homeDir)).toBe("");
  });

  test("supports read, append, replace (unique match), and overwrite", async () => {
    const homeDir = makeTempHome();
    await ensureMemoryFile(homeDir);
    const tool = createMemoryTool({ homeDir });

    const initialRead = await tool.execute({ action: "read" }, dummyContext);
    expect(initialRead.ok).toBe(true);
    expect(initialRead.char_count).toBe(0);
    expect(initialRead.char_limit).toBe(2500);
    expect(initialRead.content).toBe("");

    const appended = await tool.execute(
      { action: "append", content: "- Timezone: Asia/Kolkata" },
      dummyContext,
    );
    expect(appended.ok).toBe(true);
    expect(appended.changed).toBe(true);
    expect(appended.lines_added).toBe(1);

    const appendedAgain = await tool.execute(
      { action: "append", content: "- Prefers concise answers" },
      dummyContext,
    );
    expect(appendedAgain.ok).toBe(true);

    const missingReplace = await tool.execute(
      { action: "replace", old_text: "nonexistent", new_text: "x" },
      dummyContext,
    );
    expect(missingReplace.ok).toBe(false);

    const replaced = await tool.execute(
      {
        action: "replace",
        old_text: "- Timezone: Asia/Kolkata",
        new_text: "- Timezone: UTC",
      },
      dummyContext,
    );
    expect(replaced.ok).toBe(true);
    expect(replaced.changed).toBe(true);
    expect(await readMemory(homeDir)).toBe(
      "- Timezone: UTC\n- Prefers concise answers",
    );

    const noOp = await tool.execute(
      {
        action: "overwrite",
        content: "- Timezone: UTC\n- Prefers concise answers",
      },
      dummyContext,
    );
    expect(noOp.ok).toBe(true);
    expect(noOp.changed).toBe(false);
  });

  test("enforces character limit on writes without modifying file, while allowing read on over-limit files", async () => {
    const homeDir = makeTempHome();
    const memoryPath = resolveMemoryFilePath(homeDir);
    await Bun.write(memoryPath, "x".repeat(2600));

    const tool = createMemoryTool({ homeDir });

    const overRead = await tool.execute({ action: "read" }, dummyContext);
    expect(overRead.ok).toBe(true);
    expect(overRead.char_count).toBe(2600);
    expect(overRead.remaining_chars).toBe(0);

    const overWrite = await tool.execute(
      { action: "overwrite", content: "y".repeat(2501) },
      dummyContext,
    );
    expect(overWrite.ok).toBe(false);
    expect(overWrite.error).toContain("Character limit exceeded");
    expect((await readMemory(homeDir)).length).toBe(2600);

    const condensed = await tool.execute(
      { action: "overwrite", content: "- Condensed memory" },
      dummyContext,
    );
    expect(condensed.ok).toBe(true);
    expect(condensed.changed).toBe(true);
    expect(await readMemory(homeDir)).toBe("- Condensed memory");
  });
});
